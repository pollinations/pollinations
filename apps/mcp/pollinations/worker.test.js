import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { MCP_MAX_BODY_BYTES } from "../../../shared/mcp-request.ts";
import worker from "./worker.js";

const TOKEN = "sk_test_request_scoped";
const EXPECTED_TOOLS = [
    "changeVoice",
    "createEmbeddings",
    "createKey",
    "deleteSite",
    "deploySite",
    "generate3D",
    "generateAudio",
    "generateImage",
    "generateText",
    "generateVideo",
    "getBalance",
    "getEarnings",
    "getGenerationJob",
    "getModelStatus",
    "getProfile",
    "getUsage",
    "isolateSpeech",
    "listKeys",
    "listMcpServers",
    "listModels",
    "listQuests",
    "listSites",
    "revokeKey",
    "separateStems",
    "transcribeAudio",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient(options = {}, token = TOKEN) {
    const client = new Client(
        { name: "mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, ...options },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://mcp.pollinations.ai"),
        {
            fetch: localFetch,
            requestInit: {
                headers: { Authorization: `Bearer ${token}` },
            },
        },
    );
    await client.connect(transport);
    return client;
}

test("serves health and requires bearer auth", async () => {
    const health = await worker.fetch(
        new Request("https://mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://mcp.pollinations.ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(
        unauthorized.headers.get("www-authenticate"),
        'Bearer realm="mcp.pollinations.ai"',
    );

    const oldEndpoint = await worker.fetch(
        new Request("https://mcp.pollinations.ai/mcp"),
    );
    assert.equal(oldEndpoint.status, 404);
});

test("caps each client IP before the bearer check", async () => {
    // Counts per key like the Cloudflare binding, with a limit of 2.
    const counts = new Map();
    const refusals = [];
    const env = {
        REFUSAL_METRICS: { writeDataPoint: (point) => refusals.push(point) },
        REFUSAL_SERVICE: "mcp",
        IP_RATE_LIMITER: {
            async limit({ key }) {
                counts.set(key, (counts.get(key) ?? 0) + 1);
                return { success: counts.get(key) <= 2 };
            },
        },
    };
    const send = (ip) =>
        worker.fetch(
            new Request("https://mcp.pollinations.ai", {
                method: "POST",
                headers: { "CF-Connecting-IP": ip },
                body: "{}",
            }),
            env,
        );
    const statuses = [];
    for (let i = 0; i < 3; i++) {
        statuses.push((await send("203.0.113.7")).status);
    }
    assert.deepEqual(statuses, [401, 401, 429]);
    assert.equal((await send("203.0.113.7")).headers.get("retry-after"), "10");
    assert.equal((await send("198.51.100.1")).status, 401);
    assert.deepEqual(
        refusals,
        Array(2).fill({
            doubles: [1],
            indexes: ["mcp:IP_RATE_LIMITER"],
            blobs: ["mcp", "/", "IP_RATE_LIMITER", "unknown"],
        }),
    );
});

test("samples burst refusals and resumes exact counts in the next second", async (t) => {
    let now = 20_000;
    t.mock.method(Date, "now", () => now);
    let sampled = 0;
    t.mock.method(Math, "random", () => (++sampled % 100 === 0 ? 0 : 0.5));
    const weights = [];
    const env = {
        REFUSAL_METRICS: {
            writeDataPoint: ({ doubles }) => weights.push(doubles[0]),
        },
        REFUSAL_SERVICE: "mcp",
        IP_RATE_LIMITER: { limit: async () => ({ success: false }) },
    };
    const request = new Request("https://mcp.pollinations.ai/", {
        headers: { "CF-Connecting-IP": "203.0.113.7" },
    });

    for (let i = 0; i < 108; i++) {
        assert.equal((await worker.fetch(request, env)).status, 429);
    }
    now += 1000;
    assert.equal((await worker.fetch(request, env)).status, 429);
    assert.deepEqual(weights, [...Array(8).fill(1), 100, 1]);
});

test("serves current and 2025 Streamable HTTP without sessions", async () => {
    const modern = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    assert.equal(modern.getProtocolEra(), "modern");
    const modernTools = (await modern.listTools()).tools;
    assert.deepEqual(
        modernTools.map(({ name }) => name).sort(),
        EXPECTED_TOOLS,
    );
    await modern.close();

    const legacy = await connectClient();
    assert.equal(legacy.getProtocolEra(), "legacy");
    assert.deepEqual(
        (await legacy.listTools()).tools.map(({ name }) => name).sort(),
        EXPECTED_TOOLS,
    );
    await legacy.close();
});

test("rejects JSON-RPC batches", async () => {
    const response = await worker.fetch(
        new Request("https://mcp.pollinations.ai", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify([
                { jsonrpc: "2.0", id: 1, method: "tools/list" },
            ]),
        }),
    );
    assert.equal(response.status, 400);
});

test("rejects oversized streamed bodies before parsing JSON", async () => {
    const response = await worker.fetch(
        new Request("https://mcp.pollinations.ai", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            duplex: "half",
            body: new Blob([new Uint8Array(MCP_MAX_BODY_BYTES + 1)]).stream(),
        }),
    );
    assert.equal(response.status, 413);
});

test("keeps bearer tokens scoped to each request", async (t) => {
    const originalFetch = globalThis.fetch;
    const seenAuthorizations = new Set();
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    globalThis.fetch = async (input, init) => {
        assert.equal(
            String(input),
            "https://gen.pollinations.ai/account/balance",
        );
        const authorization = new Headers(init?.headers).get("authorization");
        seenAuthorizations.add(authorization);
        return Response.json({
            balance: authorization === "Bearer pk_first" ? 1 : 2,
        });
    };

    const options = { versionNegotiation: { mode: "auto" } };
    const firstClient = await connectClient(options, "pk_first");
    const secondClient = await connectClient(options, "sk_second");

    const [first, second] = await Promise.all([
        firstClient.callTool({ name: "getBalance", arguments: {} }),
        secondClient.callTool({ name: "getBalance", arguments: {} }),
    ]);
    assert.match(first.content[0].text, /"pollen": 1/);
    assert.match(second.content[0].text, /"pollen": 2/);
    assert.deepEqual(
        seenAuthorizations,
        new Set(["Bearer pk_first", "Bearer sk_second"]),
    );

    await Promise.all([firstClient.close(), secondClient.close()]);
});

test("generateText uses the non-streaming chat completion contract", async (t) => {
    const originalFetch = globalThis.fetch;
    let completionBody;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url === "https://gen.pollinations.ai/text/models") {
            return Response.json([{ name: "openai" }]);
        }
        if (url === "https://gen.pollinations.ai/v1/chat/completions") {
            completionBody = JSON.parse(init.body);
            return Response.json({
                model: "openai",
                choices: [
                    {
                        message: { role: "assistant", content: "hello" },
                        finish_reason: "stop",
                    },
                ],
                usage: { completion_tokens: 1 },
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    const generateTextTool = (await client.listTools()).tools.find(
        ({ name }) => name === "generateText",
    );
    assert.ok(generateTextTool);
    assert.equal(generateTextTool.inputSchema.properties.stream, undefined);
    assert.equal(
        generateTextTool.inputSchema.properties.stream_options,
        undefined,
    );

    const result = await client.callTool({
        name: "generateText",
        arguments: {
            model: "openai",
            messages: [{ role: "user", content: "hi" }],
        },
    });

    assert.equal(result.content[0].text, "hello");
    assert.deepEqual(completionBody, {
        messages: [{ role: "user", content: "hi" }],
        model: "openai",
    });
    await client.close();
});

test("generateText exposes HTTP 200 completion errors as MCP tool errors", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input) =>
        String(input).endsWith("/text/models")
            ? Response.json([{ name: "openai" }])
            : Response.json({
                  choices: [
                      {
                          message: { content: "partial answer" },
                          finish_reason: "error",
                      },
                  ],
              });
    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    t.after(() => client.close());
    const result = await client.callTool({
        name: "generateText",
        arguments: {
            model: "openai",
            messages: [{ role: "user", content: "hi" }],
        },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Chat completion failed/);
    assert.doesNotMatch(result.content[0].text, /partial answer/);
});

test("returns the image API's resource link without downloading or uploading", async (t) => {
    const originalFetch = globalThis.fetch;
    let generationBody;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    globalThis.fetch = async (input, init) => {
        const url = String(input);
        assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${TOKEN}`,
        );
        if (url === "https://gen.pollinations.ai/v1/images/generations") {
            generationBody = JSON.parse(init.body);
            return Response.json({
                created: 1,
                data: [
                    {
                        url: "https://media.pollinations.ai/generated-image",
                        media_type: "image/png",
                    },
                ],
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    const result = await client.callTool({
        name: "generateImage",
        arguments: { prompt: "a bee" },
    });
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/generated-image",
        name: "Generated image",
        mimeType: "image/png",
    });
    assert.deepEqual(generationBody, {
        prompt: "a bee",
        response_format: "url",
    });
    assert.deepEqual(JSON.parse(result.content[1].text), {
        created: 1,
        data: [
            {
                url: "https://media.pollinations.ai/generated-image",
                media_type: "image/png",
            },
        ],
    });

    await client.close();
});

test("reports a missing media link and cancels the body without uploading", async (t) => {
    const originalFetch = globalThis.fetch;
    let cancelled = false;
    let calls = 0;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input) => {
        calls++;
        assert.equal(String(input), "https://gen.pollinations.ai/3d/a%20bee");
        return new Response(
            new ReadableStream({
                cancel() {
                    cancelled = true;
                },
            }),
            { headers: { "Content-Type": "model/gltf-binary" } },
        );
    };

    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    const result = await client.callTool({
        name: "generate3D",
        arguments: { prompt: "a bee" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no public file URL/);
    assert.equal(cancelled, true);
    assert.equal(calls, 1);
    await client.close();
});

test("proxies discovery and reuses audio, video, and 3D links without uploads", async (t) => {
    const originalFetch = globalThis.fetch;
    const seen = [];
    const cancelled = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        seen.push({
            url,
            authorization: new Headers(init.headers).get("authorization"),
        });

        if (url.endsWith("/audio/models?community=false")) {
            return Response.json([{ name: "speech-test" }]);
        }
        // Gen applies the agent filter; the MCP only forwards it.
        if (url.endsWith("/audio/models?community=false&agent=true")) {
            return Response.json([{ name: "audio-agent", agent: true }]);
        }
        if (url.endsWith("/video/models")) {
            return Response.json([{ name: "veo" }]);
        }
        if (url.endsWith("/models/status?minutes=15")) {
            return Response.json({ data: [{ model: "speech-test" }] });
        }
        if (url.endsWith("/v1/embeddings")) {
            assert.deepEqual(JSON.parse(init.body), { input: "hello" });
            return Response.json({
                object: "list",
                data: [{ object: "embedding", embedding: [0.5], index: 0 }],
                model: "embedding-test",
                usage: { prompt_tokens: 1, total_tokens: 1 },
            });
        }
        if (url.endsWith("/3d/a%20bee")) {
            return new Response(
                new ReadableStream({
                    cancel() {
                        cancelled.push("3d");
                    },
                }),
                {
                    headers: {
                        "Content-Type": "model/gltf-binary",
                        Link: '<https://media.pollinations.ai/1>; rel="enclosure"',
                    },
                },
            );
        }
        if (url.endsWith("/video/a%20bee?model=veo")) {
            return new Response(
                new ReadableStream({
                    cancel() {
                        cancelled.push("video");
                    },
                }),
                {
                    headers: {
                        "Content-Type": "video/mp4",
                        Link: '<https://media.pollinations.ai/2>; rel="enclosure"',
                    },
                },
            );
        }
        if (url.endsWith("/audio/hello?model=speech-test")) {
            return new Response(
                new ReadableStream({
                    cancel() {
                        cancelled.push("audio");
                    },
                }),
                {
                    headers: {
                        "Content-Type": "audio/mpeg",
                        Link: '<https://media.pollinations.ai/3>; rel="enclosure"',
                    },
                },
            );
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    const models = await client.callTool({
        name: "listModels",
        arguments: { type: "audio", community: false },
    });
    assert.match(models.content[0].text, /speech-test/);

    const agents = await client.callTool({
        name: "listModels",
        arguments: { type: "audio", community: false, agent: true },
    });
    assert.match(agents.content[0].text, /audio-agent/);
    assert.match(agents.content[0].text, /"agent": true/);
    assert.doesNotMatch(agents.content[0].text, /speech-test/);

    const status = await client.callTool({
        name: "getModelStatus",
        arguments: { minutes: 15 },
    });
    assert.match(status.content[0].text, /speech-test/);

    const embeddings = await client.callTool({
        name: "createEmbeddings",
        arguments: { input: "hello" },
    });
    assert.match(embeddings.content[0].text, /embedding-test/);

    const model3d = await client.callTool({
        name: "generate3D",
        arguments: { prompt: "a bee" },
    });
    assert.deepEqual(model3d.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/1",
        name: "Generated 3D model",
        mimeType: "model/gltf-binary",
    });

    const video = await client.callTool({
        name: "generateVideo",
        arguments: { prompt: "a bee" },
    });
    assert.deepEqual(video.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/2",
        name: "Generated video",
        mimeType: "video/mp4",
    });

    const audio = await client.callTool({
        name: "generateAudio",
        arguments: { text: "hello", model: "speech-test" },
    });
    assert.deepEqual(audio.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/3",
        name: "Generated audio",
        mimeType: "audio/mpeg",
    });
    assert.deepEqual(cancelled, ["3d", "video", "audio"]);

    assert.ok(
        seen.every(({ authorization }) => authorization === `Bearer ${TOKEN}`),
    );
    await client.close();
});

test("serves the published Agent Skills over the skills extension", async (t) => {
    const originalFetch = globalThis.fetch;
    const seen = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const skillMarkdown = [
        "---",
        "name: polli",
        'description: "Use the Pollinations CLI."',
        'allowed-tools: "Bash(polli *)"',
        "---",
        "",
        "# polli",
        "",
    ].join("\n");

    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        seen.push({
            url,
            authorization: new Headers(init.headers).get("authorization"),
        });
        if (
            url ===
            "https://gen.pollinations.ai/.well-known/agent-skills/index.json"
        ) {
            return Response.json({
                $schema:
                    "https://schemas.agentskills.io/discovery/0.2/schema.json",
                skills: [
                    {
                        name: "polli",
                        type: "skill-md",
                        description: "Use the Pollinations CLI.",
                        url: "/.well-known/agent-skills/polli/SKILL.md",
                        digest: `sha256:${createHash("sha256")
                            .update(skillMarkdown)
                            .digest("hex")}`,
                    },
                ],
            });
        }
        if (
            url ===
            "https://gen.pollinations.ai/.well-known/agent-skills/polli/SKILL.md"
        ) {
            return new Response(skillMarkdown, {
                status: 200,
                headers: { "content-type": "text/markdown" },
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    const skills = new SkillsClient(client);
    assert.equal(skills.supported, true);

    const listing = await skills.list();
    assert.equal(listing.skills.length, 1);
    const entry = listing.skills[0];
    assert.equal(entry.uri, "skill://polli/SKILL.md");
    assert.equal(entry.frontmatter.name, "polli");
    assert.equal(entry.frontmatter["allowed-tools"], "Bash(polli *)");
    assert.equal(entry.resources.length, 1);
    assert.equal(
        entry.resources[0].size,
        new TextEncoder().encode(skillMarkdown).length,
    );
    assert.match(entry.resources[0].digest, /^sha256:[0-9a-f]{64}$/);

    const file = await skills.read(entry);
    assert.equal(file.verified, true);
    assert.match(file.text, /# polli/);

    assert.ok(
        seen.every(({ authorization }) => authorization === `Bearer ${TOKEN}`),
    );
    await client.close();
});
