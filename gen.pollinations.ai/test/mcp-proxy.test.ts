import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import { MCP_MAX_BODY_BYTES } from "@shared/mcp-request.ts";
import {
    MCP_SERVERS,
    MCP_USAGE_HEADERS,
    type McpServerDefinition,
} from "@shared/registry/mcp.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { expect, onTestFinished } from "vitest";
import worker from "../src/index.ts";

const MCP_REQUEST = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
        name: "listModels",
        arguments: {},
    },
};

test.for(["staging", "production"] as const)(
    "publishes Code Mode for external agents in %s",
    async (environment) => {
        const prefix = environment === "staging" ? "staging." : "";
        const origin = `https://${prefix}gen.pollinations.ai`;
        const endpoint = `${origin}/mcp/pollinations-code`;
        const fetchPath = async (path: string) => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(origin + path),
                { ...env, ENVIRONMENT: environment },
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return response;
        };
        for (const path of [
            "/mcp",
            "/.well-known/ai-catalog.json",
            "/.well-known/ard.json",
        ]) {
            expect(await (await fetchPath(path)).text()).toContain(endpoint);
        }
        const card = await fetchPath("/mcp/pollinations-code/server-card");
        expect(card.status).toBe(200);
        expect((await fetchPath("/mcp/pollinations-code")).status).toBe(401);
    },
);

test("requires a funded direct key and shares the code execution limit across an account’s keys", async () => {
    const funded = await createTestApiKey({ user: { tierBalance: 1 } });
    const empty = await createTestApiKey({
        user: { tierBalance: 1 },
        pollenBudget: 0,
    });
    const wallet = await createTestApiKey();
    const secondKey = await createTestApiKey({ userId: funded.userId });
    const otherAccount = await createTestApiKey({ user: { tierBalance: 1 } });
    const production = {
        ...env,
        ENVIRONMENT: "production" as const,
    };
    const call = async (key: string, method = "tools/call") => {
        const ctx = createExecutionContext();
        const res = await worker.fetch(
            new Request("https://gen.pollinations.ai/mcp/pollinations-code", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method,
                    ...(method === "tools/call"
                        ? {
                              params: {
                                  name: "code",
                                  arguments: { code: "async () => 1" },
                              },
                          }
                        : {}),
                }),
            }),
            production,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return res;
    };
    const session = await signSessionToken({
        secret: env.BETTER_AUTH_SECRET,
        userId: funded.userId,
    });
    const agent = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: funded.id,
        parentRequestId: crypto.randomUUID(),
    });
    expect((await call("sk_invalid")).status).toBe(401);
    expect((await call(session)).status).toBe(401);
    expect((await call(agent)).status).toBe(403);
    expect((await call(empty.key)).status).toBe(402);
    expect((await call(wallet.key)).status).toBe(402);
    expect((await call(wallet.key, "tools/list")).status).toBe(200);
    const execution = await call(funded.key);
    expect(execution.status).toBe(200);
    expect(await execution.json()).toEqual({
        authorization: `Bearer ${funded.key}`,
    });
    // Ten runs per account per minute, whichever of its keys sends them.
    for (let run = 2; run <= 10; run++) {
        const key = run % 2 ? funded.key : secondKey.key;
        expect((await call(key)).status).toBe(200);
    }
    const limited = await call(funded.key);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect((await call(secondKey.key)).status).toBe(429);
    expect((await call(otherAccount.key)).status).toBe(200);
    expect(await getUserBalance(drizzle(env.DB), funded.userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("lists the MCP servers exposed through Gen", async () => {
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        data: [
            {
                id: "pollinations",
                alpha: true,
                name: "Pollinations",
                description:
                    "Access Pollinations models and API capabilities through agent tools.",
                url: "https://gen.pollinations.ai/mcp/pollinations",
                pricing: {
                    description:
                        "Generation tools use each selected model's listed rate. Discovery and account tools are free.",
                    rates: [],
                },
            },
            {
                id: "ask-jev",
                alpha: true,
                name: "Ask Jev",
                description:
                    "Evaluate state with typed choice, score, and probability questions.",
                url: "https://gen.pollinations.ai/mcp/ask-jev",
                pricing: {
                    description:
                        "Decision tools use the selected decision model's listed rate, Jev by default. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "ffmpeg",
                alpha: true,
                name: "FFmpeg",
                description:
                    "Trim, convert, resize, compress, and remix audio and video.",
                url: "https://gen.pollinations.ai/mcp/ffmpeg",
                pricing: {
                    rates: [
                        {
                            name: "cloudflare.container.basic_runtime.v1",
                            label: "Runtime",
                            kind: "compute",
                            price: "0.00000778",
                            currency: "pollen",
                            quantity: 1,
                            unit: "second",
                        },
                    ],
                },
            },
            {
                id: "exa",
                alpha: true,
                name: "Exa Search",
                description:
                    "Search the live web and fetch clean content from source pages.",
                url: "https://gen.pollinations.ai/mcp/exa",
                pricing: {
                    rates: [
                        {
                            name: "exa.search.v1",
                            label: "Search",
                            kind: "search_request",
                            price: "0.007",
                            currency: "pollen",
                            quantity: 1,
                            unit: "request",
                            suffix: "up to 10 results",
                        },
                        {
                            name: "exa.contents.text.v1",
                            label: "Fetch",
                            kind: "page",
                            price: "0.001",
                            currency: "pollen",
                            quantity: 1,
                            unit: "page",
                        },
                    ],
                },
            },
            {
                id: "composio",
                alpha: true,
                name: "Connectors",
                description:
                    "Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio. Each user connects their own accounts when needed.",
                url: "https://gen.pollinations.ai/mcp/composio",
                pricing: {
                    description: "Launch price",
                    rates: [
                        {
                            name: "composio.tool_call.v1",
                            label: "Tool call",
                            kind: "tool_call",
                            price: "0.0002",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "computer",
                alpha: true,
                name: "Computer",
                description:
                    "A private persistent computer: files that survive between runs, a bash shell and JavaScript.",
                url: "https://gen.pollinations.ai/mcp/computer",
                pricing: {
                    description: "Preview price",
                    rates: [
                        {
                            name: "computer.tool_call.v1",
                            label: "Tool call",
                            kind: "tool_call",
                            price: "0.0002",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "machines",
                alpha: true,
                name: "Machines",
                description:
                    "Start, pause, resume, and run commands and file operations in Linux sandboxes.",
                url: "https://gen.pollinations.ai/mcp/machines",
                pricing: {
                    description:
                        "Sandboxes bill per running second while active; paused sandboxes cost nothing. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "calculators",
                alpha: true,
                name: "Calculators",
                description:
                    "Time, cron schedules, Unicode, color contrast, QR codes, hashes, version ordering, and ECB rates.",
                url: "https://gen.pollinations.ai/mcp/calculators",
                pricing: {
                    description: "Local utilities and public ECB rates. Free.",
                    rates: [],
                },
            },
            {
                id: "network",
                alpha: true,
                name: "Network",
                description:
                    "Public DNS records, HTTP diagnostics, IPv4/IPv6 subnets and RDAP registration data.",
                url: "https://gen.pollinations.ai/mcp/network",
                pricing: {
                    description: "Network diagnostics. Free.",
                    rates: [],
                },
            },
            {
                id: "packages",
                alpha: true,
                name: "Packages",
                description:
                    "Package versions, known vulnerabilities and public Hugging Face models and Spaces.",
                url: "https://gen.pollinations.ai/mcp/packages",
                pricing: {
                    description: "Public registry lookups. Free.",
                    rates: [],
                },
            },
            {
                id: "news",
                alpha: true,
                name: "News & Feeds",
                description:
                    "Hacker News, RSS/Atom feeds, archived snapshots and USGS earthquakes.",
                url: "https://gen.pollinations.ai/mcp/news",
                pricing: {
                    description: "Free public sources. Upstream limits apply.",
                    rates: [],
                },
            },
            {
                id: "research",
                alpha: true,
                name: "Research",
                description:
                    "Wikipedia, Wiktionary, Wikidata, RFCs, biomedical literature, arXiv, Crossref and World Bank data.",
                url: "https://gen.pollinations.ai/mcp/research",
                pricing: {
                    description:
                        "Research lookups are free. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "pollinations-code",
                alpha: true,
                name: "Pollinations Code",
                description:
                    "Run JavaScript that combines Pollinations discovery and generation tools.",
                url: "https://gen.pollinations.ai/mcp/pollinations-code",
                pricing: {
                    description:
                        "Generation uses the selected model's listed rate. No additional execution fee.",
                    rates: [],
                },
            },
            {
                id: "repo",
                alpha: true,
                name: "Pollinations Repo",
                description:
                    "Keyword and semantic search plus file reading over the pollinations/pollinations repository on main.",
                url: "https://gen.pollinations.ai/mcp/repo",
                pricing: {
                    rates: [
                        {
                            name: "repo.search.v1",
                            label: "Search",
                            kind: "search_request",
                            price: "0",
                            currency: "pollen",
                            quantity: 1,
                            unit: "request",
                            suffix: "up to 10 results",
                        },
                        {
                            name: "repo.read_file.v1",
                            label: "Read file",
                            kind: "tool_call",
                            price: "0",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "visuals",
                alpha: true,
                name: "Visuals",
                description:
                    "Render charts, Mermaid diagrams and tables as hosted PNG images.",
                url: "https://gen.pollinations.ai/mcp/visuals",
                pricing: {
                    rates: [
                        {
                            name: "cloudflare.browser_run.v1",
                            label: "Rendering",
                            kind: "compute",
                            price: "0.000025",
                            currency: "pollen",
                            quantity: 1,
                            unit: "second",
                        },
                    ],
                },
            },
        ],
    });
});

test("routes Pollinations MCP with caller authorization for downstream billing", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/pollinations",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "pollinations proxied" }],
        },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("routes Ask Jev with caller authorization without an extra MCP debit", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "jev_decide",
            arguments: {
                state: "The invoice is paid.",
                questions: {
                    paid: { type: "noul", instructions: "Is it paid?" },
                },
            },
        },
    };
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ask-jev",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
        },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        pathname: "/",
        authorization: `Bearer ${key}`,
        cookie: null,
        payload,
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("routes Machines with caller authorization without an extra MCP debit", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_sandboxes", arguments: {} },
    };
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/machines",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
        },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        pathname: "/",
        authorization: `Bearer ${key}`,
        cookie: null,
        payload,
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test.for(MCP_SERVERS.map(({ id }) => id))(
    "requires a Pollinations credential before invoking %s",
    async (serverId) => {
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(response.status).toBe(401);
    },
);

test.for(
    MCP_SERVERS.filter(
        (server: McpServerDefinition) =>
            server.billing === "downstream" &&
            server.forwardAuthorization !== true,
    ).map(({ id }) => id),
)(
    "free %s strips caller credentials and remains callable with zero balance",
    async (serverId) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const payload = {
            ...MCP_REQUEST,
            params: { name: "opaque_proxy_test", arguments: {} },
        };
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    Cookie: "session=private",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
            },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            pathname: "/",
            authorization: null,
            cookie: null,
            payload,
        });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: 0,
            packBalance: 0,
        });
    },
);

test("proxies FFmpeg without caller credentials and bills reported usage", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "ffmpeg proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.75,
    });
});

test("bills Visuals' reported browser time from the paid balance", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/visuals",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "visuals proxied" }] },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.875,
    });
});

test("proxies Exa without caller credentials and bills reported usage", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp/exa", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            Cookie: "session=private",
            "Content-Type": "application/json",
        },
        body: JSON.stringify(MCP_REQUEST),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "exa proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.993,
    });
});

test("returns a successful answer and charges nothing when a receipt is malformed", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp/exa", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            ...MCP_REQUEST,
            params: { name: "broken", arguments: {} },
        }),
    });

    // The tool ran; only its receipt was bad. The answer must survive and
    // nothing may be billed on a receipt Gen could not parse.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "exa proxied" }],
        },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("routes Composio with the authenticated user", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/composio",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "x-pollinations-user-id": "spoofed-user",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: userId }] },
    });
});

test.for([
    "ask-jev",
    "composio",
    "computer",
    "exa",
    "ffmpeg",
    "pollinations",
    "pollinations-code",
    "visuals",
])(
    "rejects oversized streamed %s requests before parsing JSON",
    async (serverId) => {
        const { key } = await createTestApiKey();
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: new Blob([
                    new Uint8Array(MCP_MAX_BODY_BYTES + 1),
                ]).stream(),
            },
        );

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
            error: { code: "PAYLOAD_TOO_LARGE" },
        });
    },
);

test("routes a streamed Computer call and bills the authenticated user", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1, githubId: 583231, githubUsername: "octocat" },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/computer",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "x-pollinations-user-id": "spoofed-user",
                "x-pollinations-user-github": "1+spoofed",
                "Content-Type": "application/json",
            },
            body: new Blob([JSON.stringify(MCP_REQUEST)]).stream(),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [
                { type: "text", text: `computer:${userId}:583231+octocat` },
            ],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.9998,
    });
});

test("refuses agent run tokens on Connectors", async () => {
    const parent = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/composio",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(403);
});

test("gives each agent its own Computer on the account, kept across runs", async () => {
    const parent = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const computerFor = async (authorization: string) => {
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/computer",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${authorization}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(response.status).toBe(200);
        return response.text();
    };
    const runOf = (agentModelId: string) =>
        signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: parent.id,
            parentRequestId: crypto.randomUUID(),
            agentModelId,
        });

    const agentOne = await computerFor(
        await runOf("community/owner/agent-one"),
    );
    expect(agentOne).toContain(
        `computer:${parent.userId}:agent:community/owner/agent-one:null`,
    );
    expect(await computerFor(await runOf("community/owner/agent-one"))).toBe(
        agentOne,
    );
    expect(
        await computerFor(await runOf("community/owner/agent-two")),
    ).not.toBe(agentOne);
    expect(await computerFor(parent.key)).not.toBe(agentOne);
});

test("withholds the account owner's GitHub identity from agent runs on Computer", async () => {
    const parent = await createTestApiKey({
        user: { tierBalance: 1, githubId: 583231, githubUsername: "octocat" },
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
        agentModelId: "community/owner/agent-one",
    });

    const agentResponse = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/computer",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "x-pollinations-user-github": "1+spoofed",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );
    expect(agentResponse.status).toBe(200);
    expect(await agentResponse.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [
                {
                    type: "text",
                    text: `computer:${parent.userId}:agent:community/owner/agent-one:null`,
                },
            ],
        },
    });

    const ownerResponse = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/computer",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${parent.key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );
    expect(ownerResponse.status).toBe(200);
    expect(await ownerResponse.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [
                {
                    type: "text",
                    text: `computer:${parent.userId}:583231+octocat`,
                },
            ],
        },
    });
});

// The dashboard calls gen with its session token only for sandboxes.
test.for(["composio", "computer"])(
    "refuses a dashboard session on %s",
    async (serverId) => {
        const { userId } = await createTestApiKey({
            user: { packBalance: 1 },
        });
        const token = await signSessionToken({
            secret: env.BETTER_AUTH_SECRET,
            userId,
        });
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );

        expect(response.status).toBe(401);
        expect(await response.text()).not.toContain(userId);
    },
);

test("refuses receipt-billed tool calls from an empty wallet but keeps initialization free", async () => {
    const { key } = await createTestApiKey();
    const callFfmpeg = (body: unknown) =>
        SELF.fetch("https://gen.pollinations.ai/mcp/ffmpeg", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });

    const refused = await callFfmpeg(MCP_REQUEST);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({
        error: { code: "INSUFFICIENT_BALANCE" },
    });
    const initialized = await callFfmpeg({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
    });
    expect(initialized.status).toBe(200);
});

test("Repo search and file reads work with an empty wallet and keep caller credentials private", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 0 },
    });
    // The Repo test stub answers 500 if any caller credential reaches it.
    const callRepo = (name: string, via: "bearer" | "header" | "query") => {
        return SELF.fetch(
            `https://gen.pollinations.ai/mcp/repo${via === "query" ? `?key=${key}` : ""}`,
            {
                method: "POST",
                headers: {
                    ...(via === "bearer" && { Authorization: `Bearer ${key}` }),
                    ...(via === "header" && { "X-API-Key": key }),
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    ...MCP_REQUEST,
                    params: { name, arguments: {} },
                }),
            },
        );
    };

    expect((await callRepo("read_file", "header")).status).toBe(200);
    expect((await callRepo("read_file", "query")).status).toBe(200);
    expect((await callRepo("search_code", "bearer")).status).toBe(200);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0,
    });
});

test("records a Repo search's real cost while a funded wallet pays nothing", async () => {
    const tinybird = createMockTinybird();
    const mocks = createFetchMock({ tinybird });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 1 },
    });
    const ctx = createExecutionContext();
    // The Repo test stub reports 0, as the deployed Worker does; Gen takes
    // the cost from the registry rate.
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/repo", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: { name: "search_code", arguments: {} },
            }),
        }),
        env,
        ctx,
    );
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 1,
    });
    expect(tinybird.state.events).toEqual([
        expect.objectContaining({
            eventType: "mcp.call",
            modelUsed: "repo",
            totalCost: 0.00075,
            totalPrice: 0,
            isBilledUsage: false,
        }),
    ]);
});

test("bills a two-action Connectors call at today's price and records its estimated cost", async () => {
    const tinybird = createMockTinybird();
    const mocks = createFetchMock({ tinybird });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 1 },
    });
    const ctx = createExecutionContext();
    // A two-action call; the Connectors test stub answers with the deployed
    // Worker's receipt for it.
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/composio", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: {
                    name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                    arguments: {
                        tools: [
                            { tool_slug: "GMAIL_SEND_EMAIL" },
                            { tool_slug: "SLACK_SEND_MESSAGE" },
                        ],
                    },
                },
            }),
        }),
        env,
        ctx,
    );
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(1 - 0.0004, 8);
    expect(tinybird.state.events).toEqual([
        expect.objectContaining({
            eventType: "mcp.call",
            modelUsed: "composio",
            isBilledUsage: true,
        }),
    ]);
    expect(tinybird.state.events[0].totalCost).toBeCloseTo(2 * 0.002, 8);
    expect(tinybird.state.events[0].totalPrice).toBeCloseTo(0.0004, 8);
});

test("limits Repo searches per account across its keys, separately per account, and leaves file reads unlimited", async () => {
    const first = await createTestApiKey();
    const second = await createTestApiKey({ userId: first.userId });
    const other = await createTestApiKey();
    const call = (key: string, name: string) =>
        SELF.fetch("https://gen.pollinations.ai/mcp/repo", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: { name, arguments: {} },
            }),
        });

    // The test environment allows 3 searches per minute per account.
    expect((await call(first.key, "search_code")).status).toBe(200);
    expect((await call(first.key, "search_code")).status).toBe(200);
    expect((await call(second.key, "search_code")).status).toBe(200);
    // A second key on the same account shares the limit.
    const limited = await call(second.key, "search_code");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    // Another account has its own limit.
    expect((await call(other.key, "search_code")).status).toBe(200);
    expect((await call(first.key, "read_file")).status).toBe(200);
});

test("refuses receipt-billed tool calls from a key with no budget left", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 10, packBalance: 0 },
        pollenBudget: 0,
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
        error: { code: "KEY_BUDGET_EXHAUSTED" },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 10,
        packBalance: 0,
    });
});

test("refuses tool calls from a Quest Pollen only key without Quest Pollen", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 10 },
        questPollenOnly: true,
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
        error: { code: "QUEST_POLLEN_ONLY" },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 10,
    });
});

test.for(["pollinations", "composio"])(
    "rejects JSON-RPC batch requests at the %s proxy",
    async (serverId) => {
        const { key } = await createTestApiKey();
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify([MCP_REQUEST]),
            },
        );

        expect(response.status).toBe(400);
        expect(await response.text()).toContain(
            "MCP batch requests are not supported",
        );
    },
);

test("bills FFmpeg MCP usage when authorized with an ag_ run token", async () => {
    const parent = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
    });

    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "ffmpeg proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), parent.userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.75,
    });
});

test.each([
    { count: 3, balance: 0.0006, status: 200 },
    { count: 3, balance: 0.00059999, status: 402 },
    { count: 50, balance: 0.01, status: 200 },
    { count: 50, balance: 0.00999999, status: 402 },
    { count: 51, balance: 0, status: 400 },
    { count: 51, balance: 1, status: 400 },
])(
    "Composio multi-execute with $count tools and $balance Pollen returns $status",
    async ({ count, balance, status }) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: balance },
        });
        const tools = Array.from({ length: count }, (_, i) => ({
            tool_slug: `ACTION_${i}`,
        }));
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/composio",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                        arguments: { tools },
                    },
                }),
            },
        );
        expect(response.status).toBe(status);
        if (status === 400) {
            expect(await response.text()).toContain("at most 50 tools");
        }
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: status === 200 ? 0 : balance,
            packBalance: 0,
        });
    },
);
test("rejects an oversized MCP JSON-RPC body before dispatching it", async () => {
    const { key } = await createTestApiKey({ user: { tierBalance: 1 } });
    // ~9 MB of JSON-RPC tool arguments against the 8 MiB MCP body cap —
    // the route family was the one authenticated JSON surface on gen
    // without a body limit (chat/messages carry 32/100 MiB, image JSON
    // routes their own). 8 MiB keeps the umbrella's documented 5 MB
    // deploySite payloads working, so the oversized probe must exceed it.
    const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "listModels",
            arguments: { filler: "x".repeat(9 * 1024 * 1024) },
        },
    });

    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: payload,
        },
    );

    expect(response.status).toBe(413);
});

test("rejects an oversized chunked MCP JSON-RPC body without a content-length", async () => {
    const { key } = await createTestApiKey({ user: { tierBalance: 1 } });
    const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "listModels",
            arguments: { filler: "x".repeat(9 * 1024 * 1024) },
        },
    });
    // Stream the same oversized payload with no content-length header so
    // only a running byte count can reject it.
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            const bytes = new TextEncoder().encode(payload);
            for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
                controller.enqueue(
                    bytes.slice(offset, offset + 64 * 1024),
                );
            }
            controller.close();
        },
    });

    const response = await SELF.fetch("https://gen.pollinations.ai/mcp/ffmpeg", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body,
    });

    expect(response.status).toBe(413);
});

test("still dispatches a small MCP JSON-RPC body under the cap", async () => {
    const { key } = await createTestApiKey({ user: { tierBalance: 1 } });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: {
                    name: "listModels",
                    arguments: { filler: "x".repeat(64 * 1024) },
                },
            }),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
        result: { content: [{ type: "text", text: "ffmpeg proxied" }] },
    });
});

// The whitelist left these servers uncapped on main; every server must now
// refuse an oversized body before the gateway buffers it.
test.each(["repo", "news", "packages"])(
    "rejects an oversized MCP JSON-RPC body for %s",
    async (serverId) => {
        const { key } = await createTestApiKey({ user: { tierBalance: 1 } });
        const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
                name: "anyTool",
                arguments: { filler: "x".repeat(9 * 1024 * 1024) },
            },
        });
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: payload,
            },
        );
        expect(response.status).toBe(413);
    },
);

test.for(["composio", "computer"])(
    "refuses website-authorized BYOP keys on user-scoped %s while allowing local loopback keys",
    async (serverId) => {
        const websiteKey = await createTestApiKey({
            user: { tierBalance: 1, githubId: 583231, githubUsername: "octocat" },
            metadata: { redirectOrigin: "https://third-party-app.example" },
        });
        const refused = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${websiteKey.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(refused.status).toBe(403);
        expect(
            await getUserBalance(drizzle(env.DB), websiteKey.userId),
        ).toEqual({
            tierBalance: 1,
            packBalance: 0,
        });

        const loopbackKey = await createTestApiKey({
            user: { tierBalance: 1 },
            metadata: { redirectOrigin: "http://127.0.0.1:43123" },
        });
        const allowed = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${loopbackKey.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(allowed.status).toBe(200);
    },
);

test.for(["composio", "computer", "exa", "ffmpeg"])(
    "refuses model-restricted API keys on user-scoped and receipt-billed %s",
    async (serverId) => {
        for (const allowedModels of [[], ["openai/gpt-5-nano"]]) {
            const { key, userId } = await createTestApiKey({
                user: { tierBalance: 1 },
                allowedModels,
            });
            const response = await SELF.fetch(
                `https://gen.pollinations.ai/mcp/${serverId}`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(MCP_REQUEST),
                },
            );
            expect(response.status).toBe(403);
            expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
                tierBalance: 1,
                packBalance: 0,
            });
        }
    },
);

test("allows agent run tokens from a model-scoped key to call permitted MCP tools", async () => {
    const parent = await createTestApiKey({
        user: { tierBalance: 1 },
        allowedModels: ["openai/gpt-5-nano"],
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
        agentModelId: "community/owner/agent-one",
    });

    const computer = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/computer",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );
    expect(computer.status).toBe(200);

    const ffmpeg = await SELF.fetch("https://gen.pollinations.ai/mcp/ffmpeg", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(MCP_REQUEST),
    });
    expect(ffmpeg.status).toBe(200);
});
