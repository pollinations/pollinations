import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
    FFMPEG_MCP_PRICE_PER_SECOND,
    MCP_USAGE_HEADERS,
} from "../../../shared/registry/mcp.ts";
import { runFfmpeg, runFfprobe } from "./container-runtime.js";
import { createWorker } from "./worker.js";

const SOURCE = "https://media.pollinations.ai/source";
const SECOND_SOURCE = "https://media.pollinations.ai/second-source";

function createHarness(options = {}) {
    const calls = {
        run: [],
        probe: [],
        upload: [],
        destroy: 0,
        responses: [],
        sourceFetches: [],
    };
    const container = {
        async run(inputs, args, outputExtension, deadlineMs) {
            calls.run.push({
                inputs: await Promise.all(
                    inputs.map(
                        async (input) =>
                            new Uint8Array(
                                await new Response(input).arrayBuffer(),
                            ),
                    ),
                ),
                args,
                outputExtension,
                deadlineMs,
            });
            return (
                options.runResult ?? {
                    ok: true,
                    output: new Blob([new Uint8Array([4, 5, 6])]).stream(),
                    bytes: 3,
                    stderr: "",
                }
            );
        },
        async probe(input, deadlineMs) {
            calls.probe.push({
                input: new Uint8Array(await new Response(input).arrayBuffer()),
                deadlineMs,
            });
            return (
                options.probeResult ?? {
                    ok: true,
                    info: { format: { duration: "1.5" }, streams: [] },
                    stderr: "",
                }
            );
        },
        async destroy() {
            calls.destroy += 1;
        },
    };
    const env = {
        FFMPEG: {},
        MEDIA: {
            async upload(body, input) {
                calls.upload.push({
                    body: new Uint8Array(
                        await new Response(body).arrayBuffer(),
                    ),
                    input,
                });
                if (options.uploadError) throw options.uploadError;
                return {
                    id: "output",
                    url: "https://media.pollinations.ai/output",
                    contentType: input.contentType,
                    size: input.size,
                };
            },
        },
    };
    const worker = createWorker({
        getContainerImpl: () => container,
        createFixedLengthStreamImpl: () => new TransformStream(),
        sourceTimeoutMs: options.sourceTimeoutMs,
        fetchImpl: async (url, init) => {
            calls.sourceFetches.push(url.toString());
            assert.equal(init.redirect, "manual");
            if (options.fetchImpl) return options.fetchImpl(url, init);
            assert.ok(
                (
                    options.expectedSources ?? [
                        options.expectedSource ?? SOURCE,
                    ]
                ).includes(url.toString()),
            );
            return (
                options.sourceResponse ??
                new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "Content-Length": "3" },
                })
            );
        },
    });
    return { calls, env, worker };
}

async function connect(worker, env, calls) {
    const client = new Client(
        { name: "ffmpeg-mcp-test", version: "0.0.1" },
        { capabilities: {} },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://ffmpeg.internal"),
        {
            fetch: async (input, init) => {
                const request =
                    input instanceof Request ? input : new Request(input, init);
                const response = await worker.fetch(request, env);
                calls.responses.push(response.clone());
                return response;
            },
        },
    );
    await client.connect(transport);
    return client;
}

test("runs FFmpeg from the directory containing downloaded inputs", async () => {
    const execCalls = [];
    const runtime = {
        running: true,
        async exec(command, options = {}) {
            execCalls.push({ command, options });
            if (command[0] === "tee") {
                return {
                    exitCode: Promise.resolve(0),
                    stderr: new Blob([]).stream(),
                };
            }
            if (command[0] === "ffmpeg") {
                return {
                    exitCode: Promise.resolve(1),
                    stderr: new Blob(["test failure"]).stream(),
                    kill() {},
                };
            }
            assert.fail(`Unexpected command: ${command.join(" ")}`);
        },
    };

    await runFfmpeg(
        runtime,
        () => undefined,
        [new Blob([new Uint8Array([1, 2, 3])]).stream()],
        ["-i", "input0"],
        "mp4",
        Date.now() + 1_000,
    );

    assert.equal(execCalls[1].command[0], "ffmpeg");
    assert.equal(execCalls[1].options.cwd, "/work");
});

test("runs ffprobe against the downloaded input and parses its JSON output", async () => {
    const execCalls = [];
    const runtime = {
        running: true,
        async exec(command, options = {}) {
            execCalls.push({ command, options });
            if (command[0] === "tee") {
                return {
                    exitCode: Promise.resolve(0),
                    stderr: new Blob([]).stream(),
                };
            }
            if (command[0] === "ffprobe") {
                return {
                    exitCode: Promise.resolve(0),
                    stdout: new Blob([
                        JSON.stringify({
                            format: { duration: "2.0" },
                            streams: [{ codec_type: "video" }],
                        }),
                    ]).stream(),
                    stderr: new Blob([]).stream(),
                    kill() {},
                };
            }
            assert.fail(`Unexpected command: ${command.join(" ")}`);
        },
    };

    const result = await runFfprobe(
        runtime,
        new Blob([new Uint8Array([1, 2, 3])]).stream(),
        Date.now() + 1_000,
    );

    assert.equal(execCalls[1].command[0], "ffprobe");
    assert.equal(execCalls[1].options.cwd, "/work");
    assert.deepEqual(result, {
        ok: true,
        info: {
            format: { duration: "2.0" },
            streams: [{ codec_type: "video" }],
        },
        stderr: "",
    });
});

test("reports an ffprobe failure instead of throwing on bad input", async () => {
    const runtime = {
        running: true,
        async exec(command) {
            if (command[0] === "tee") {
                return {
                    exitCode: Promise.resolve(0),
                    stderr: new Blob([]).stream(),
                };
            }
            if (command[0] === "ffprobe") {
                return {
                    exitCode: Promise.resolve(1),
                    stdout: new Blob([]).stream(),
                    stderr: new Blob(["Invalid data found"]).stream(),
                    kill() {},
                };
            }
            assert.fail(`Unexpected command: ${command.join(" ")}`);
        },
    };

    const result = await runFfprobe(
        runtime,
        new Blob([new Uint8Array([1, 2, 3])]).stream(),
        Date.now() + 1_000,
    );
    assert.deepEqual(result, { ok: false, stderr: "Invalid data found" });
});

test("serves stateless MCP without caller credentials", async () => {
    const { calls, env, worker } = createHarness();
    const client = await connect(worker, env, calls);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(
        tools.map(({ name }) => name),
        ["runFfmpeg", "probeMedia"],
    );
    for (const tool of tools) {
        assert.ok(
            tool.description.includes(
                `$${FFMPEG_MCP_PRICE_PER_SECOND.toFixed(8)} per active second`,
            ),
        );
    }
    assert.match(
        tools[0].inputSchema.properties.args.description,
        /exact names/,
    );
    assert.equal(
        calls.responses.some((response) =>
            response.headers.has(MCP_USAGE_HEADERS.cost),
        ),
        false,
    );
    await client.close();
});

test("rejects JSON-RPC batches before running tools", async () => {
    const { calls, env, worker } = createHarness();
    const response = await worker.fetch(
        new Request("https://ffmpeg.internal", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([
                { jsonrpc: "2.0", id: 1, method: "tools/list" },
            ]),
        }),
        env,
    );
    assert.equal(response.status, 400);
    assert.equal(calls.run.length, 0);
});

test("runs multi-input FFmpeg, uploads the output, and reports trusted usage", async () => {
    const { calls, env, worker } = createHarness({
        expectedSources: [SOURCE, SECOND_SOURCE],
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE, SECOND_SOURCE],
            args: [
                "-i",
                "input0",
                "-i",
                "input1",
                "-filter_complex",
                "[0:v][1:v]overlay",
            ],
            outputExtension: "mp4",
        },
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/output",
        name: "FFmpeg output",
        mimeType: "video/mp4",
    });
    assert.deepEqual(calls.run[0].inputs, [
        new Uint8Array([1, 2, 3]),
        new Uint8Array([1, 2, 3]),
    ]);
    assert.deepEqual(calls.run[0].args, [
        "-i",
        "input0",
        "-i",
        "input1",
        "-filter_complex",
        "[0:v][1:v]overlay",
    ]);
    assert.deepEqual(calls.upload[0].body, new Uint8Array([4, 5, 6]));
    assert.equal(calls.destroy, 1);

    const response = calls.responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.tool), "runFfmpeg");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "200");
    assert.equal(
        response.headers.get(MCP_USAGE_HEADERS.adjustmentId),
        "cloudflare.container.basic_runtime.v1",
    );
    assert.ok(Number(response.headers.get(MCP_USAGE_HEADERS.cost)) >= 0);
    await client.close();
});

test("accepts public HTTPS media and raw FFmpeg input arguments", async () => {
    const publicSource = "https://cdn.example.com/source.mp4";
    const { calls, env, worker } = createHarness({
        expectedSource: publicSource,
    });
    const client = await connect(worker, env, calls);
    const success = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [publicSource],
            args: ["-i", "input0"],
            outputExtension: "mkv",
        },
    });
    assert.equal(success.isError, undefined);
    assert.equal(calls.upload[0].input.contentType, "application/octet-stream");

    assert.equal(calls.run.length, 1);
    await client.close();
});

test("caps FFmpeg at 128 sources before fetching or executing", async () => {
    const sources = Array.from(
        { length: 128 },
        (_, index) => `https://media.pollinations.ai/source-${index}`,
    );
    const { calls, env, worker } = createHarness({ expectedSources: sources });
    const client = await connect(worker, env, calls);
    const args = ["-i", "input127"];
    try {
        const rejected = await client.callTool({
            name: "runFfmpeg",
            arguments: {
                sources: [...sources, SOURCE],
                args,
                outputExtension: "mp4",
            },
        });
        assert.equal(rejected.isError, true);
        assert.match(rejected.content[0].text, /at most 128 sources per run/);
        assert.equal(calls.sourceFetches.length, 0);
        assert.equal(calls.run.length, 0);
        assert.equal(calls.upload.length, 0);
        assert.equal(
            calls.responses.at(-1).headers.get(MCP_USAGE_HEADERS.cost),
            null,
        );

        const result = await client.callTool({
            name: "runFfmpeg",
            arguments: { sources, args, outputExtension: "mp4" },
        });
        assert.equal(result.isError, undefined);
        assert.deepEqual(calls.sourceFetches, sources);
        assert.equal(calls.run[0].inputs.length, 128);
    } finally {
        await client.close();
    }
});

test("revalidates public HTTPS redirects", async () => {
    const redirectedSource = "https://cdn.example.com/source.mp4";
    const { calls, env, worker } = createHarness({
        expectedSource: undefined,
        fetchImpl: async (url) => {
            if (url.toString() === SOURCE) {
                return new Response(null, {
                    status: 302,
                    headers: { Location: redirectedSource },
                });
            }
            assert.equal(url.toString(), redirectedSource);
            return new Response(new Uint8Array([1, 2, 3]), {
                headers: { "Content-Length": "3" },
            });
        },
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE],
            args: ["-i", "input0"],
            outputExtension: "mp4",
        },
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(calls.sourceFetches, [SOURCE, redirectedSource]);
    await client.close();

    const unsafe = createHarness({
        fetchImpl: async () =>
            new Response(null, {
                status: 302,
                headers: { Location: "https://localhost/private.mp4" },
            }),
    });
    const unsafeClient = await connect(unsafe.worker, unsafe.env, unsafe.calls);
    const unsafeResult = await unsafeClient.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE],
            args: ["-i", "input0"],
            outputExtension: "mp4",
        },
    });
    assert.equal(unsafeResult.isError, true);
    assert.equal(unsafe.calls.run.length, 0);
    assert.equal(
        unsafe.calls.responses.at(-1).headers.has(MCP_USAGE_HEADERS.cost),
        false,
    );
    await unsafeClient.close();
});

test("rejects unsafe source URLs before execution", async () => {
    const { calls, env, worker } = createHarness();
    const client = await connect(worker, env, calls);
    for (const source of [
        "http://example.com/source.mp4",
        "https://localhost/source.mp4",
        "https://127.0.0.1/source.mp4",
        "https://user:secret@example.com/source.mp4",
    ]) {
        const result = await client.callTool({
            name: "runFfmpeg",
            arguments: {
                sources: [source],
                args: ["-i", "input0"],
                outputExtension: "mp4",
            },
        });
        assert.equal(result.isError, true);
    }
    assert.equal(calls.run.length, 0);
    assert.equal(
        calls.responses.some((response) =>
            response.headers.has(MCP_USAGE_HEADERS.cost),
        ),
        false,
    );
    await client.close();
});

test("rejects source responses without a known size", async () => {
    const { calls, env, worker } = createHarness({
        sourceResponse: new Response(new Uint8Array([1, 2, 3])),
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE],
            args: ["-i", "input0"],
            outputExtension: "mp4",
        },
    });
    assert.equal(result.isError, true);
    assert.equal(calls.run.length, 0);
    assert.equal(
        calls.responses.at(-1).headers.has(MCP_USAGE_HEADERS.cost),
        false,
    );
    await client.close();
});

test("probes public HTTPS media and returns ffprobe metadata", async () => {
    const { calls, env, worker } = createHarness();
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "probeMedia",
        arguments: { source: SOURCE },
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), {
        source: SOURCE,
        format: { duration: "1.5" },
        streams: [],
    });
    assert.deepEqual(calls.probe[0].input, new Uint8Array([1, 2, 3]));
    assert.equal(calls.destroy, 1);
    assert.equal(calls.run.length, 0);
    assert.equal(calls.upload.length, 0);

    const response = calls.responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.tool), "probeMedia");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "200");
    assert.ok(Number(response.headers.get(MCP_USAGE_HEADERS.cost)) >= 0);
    await client.close();
});

test("rejects unsafe source URLs for probeMedia before execution", async () => {
    const { calls, env, worker } = createHarness();
    const client = await connect(worker, env, calls);
    for (const source of [
        "http://example.com/source.mp4",
        "https://localhost/source.mp4",
        "https://127.0.0.1/source.mp4",
        "https://user:secret@example.com/source.mp4",
    ]) {
        const result = await client.callTool({
            name: "probeMedia",
            arguments: { source },
        });
        assert.equal(result.isError, true);
    }
    assert.equal(calls.probe.length, 0);
    await client.close();
});

test("reports a failure for probeMedia when ffprobe fails", async () => {
    const { calls, env, worker } = createHarness({
        probeResult: { ok: false, stderr: "invalid data" },
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "probeMedia",
        arguments: { source: SOURCE },
    });
    assert.equal(result.isError, true);
    const response = calls.responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "422");
    assert.ok(response.headers.has(MCP_USAGE_HEADERS.cost));
    assert.equal(calls.destroy, 1);
    await client.close();
});

test("reports usage for executed failures", async () => {
    for (const options of [
        { runResult: { ok: false, stderr: "bad filter" }, status: 422 },
        { uploadError: new Error("media unavailable"), status: 502 },
    ]) {
        const { calls, env, worker } = createHarness(options);
        const client = await connect(worker, env, calls);
        const result = await client.callTool({
            name: "runFfmpeg",
            arguments: {
                sources: [SOURCE],
                args: ["-i", "input0"],
                outputExtension: "mp4",
            },
        });
        assert.equal(result.isError, true);
        const response = calls.responses.at(-1);
        assert.equal(
            response.headers.get(MCP_USAGE_HEADERS.status),
            String(options.status),
        );
        assert.ok(response.headers.has(MCP_USAGE_HEADERS.cost));
        assert.equal(calls.destroy, 1);
        await client.close();
    }
});

test("a stalled source body times out, releases the container, and bills the run", async () => {
    const { calls, env, worker } = createHarness({
        sourceTimeoutMs: 50,
        fetchImpl: (_url, init) => {
            assert.equal(init.redirect, "manual");
            assert.ok(init.signal instanceof AbortSignal);
            // Server answers with valid headers and a plausible size, then
            // never delivers body bytes until the fetch deadline aborts.
            return new Response(
                new ReadableStream({
                    start(controller) {
                        init.signal.addEventListener("abort", () =>
                            controller.error(new Error("source timed out")),
                        );
                    },
                }),
                { headers: { "Content-Length": "100000000" } },
            );
        },
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE],
            args: ["-i", "input0"],
            outputExtension: "mp4",
        },
    });
    assert.equal(result.isError, true);
    assert.equal(calls.run.length, 0);
    assert.equal(calls.destroy, 1);
    const response = calls.responses.at(-1);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "502");
    assert.ok(response.headers.has(MCP_USAGE_HEADERS.cost));
    await client.close();
});

test("a source that never answers headers times out before any container starts", async () => {
    const { calls, env, worker } = createHarness({
        sourceTimeoutMs: 50,
        fetchImpl: (_url, init) => {
            assert.ok(init.signal instanceof AbortSignal);
            return new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () =>
                    reject(new Error("source timed out")),
                );
            });
        },
    });
    const client = await connect(worker, env, calls);
    const result = await client.callTool({
        name: "runFfmpeg",
        arguments: {
            sources: [SOURCE],
            args: ["-i", "input0"],
            outputExtension: "mp4",
        },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Source fetch timed out/);
    assert.equal(calls.run.length, 0);
    assert.equal(calls.destroy, 0);
    assert.equal(
        calls.responses.some((response) =>
            response.headers.has(MCP_USAGE_HEADERS.cost),
        ),
        false,
    );
    await client.close();
});
