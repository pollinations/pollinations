import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { MCP_USAGE_HEADERS } from "../../../shared/registry/mcp.ts";
import { createWorker } from "./worker.js";

const PNG = new Uint8Array([137, 80, 78, 71]);

// A browser that records what the Worker asks of it. `evaluateError` is the
// message the page returns for a bad spec or Mermaid source; `evaluateHang`
// never answers the drawing call, the way a spec that keeps the browser busy
// does; `disconnect` rejects the drawing call the way a lost browser does;
// `box` is the drawn element's size; `launchError` and `uploadError` fail
// those steps; `renderTimeoutMs` shortens the render deadline for the tests.
function createHarness({
    evaluateError,
    evaluateHang,
    disconnect,
    box = { width: 600, height: 400 },
    launchError,
    uploadError,
    renderTimeoutMs,
} = {}) {
    const calls = {
        launches: 0,
        closed: 0,
        scripts: [],
        requests: [],
        uploads: [],
        responses: [],
    };
    const page = {
        setDefaultTimeout() {},
        async setRequestInterception(on) {
            assert.equal(on, true);
        },
        on(event, handler) {
            assert.equal(event, "request");
            for (const url of ["about:blank", "https://example.com/data"]) {
                handler({
                    url: () => url,
                    continue: () => calls.requests.push(["continue", url]),
                    abort: () => calls.requests.push(["abort", url]),
                });
            }
        },
        async setViewport() {},
        async setContent() {},
        async addScriptTag({ content }) {
            calls.scripts.push(content);
        },
        async evaluate(_draw, input) {
            calls.drawInput = input;
            if (disconnect) throw new Error("Protocol error: Target closed");
            if (evaluateHang) return new Promise(() => {});
            return evaluateError;
        },
        async $(selector) {
            assert.equal(selector, "#out");
            return {
                boundingBox: async () => box,
                screenshot: async () => PNG,
            };
        },
    };
    const env = {
        MEDIA: {
            async upload(body, input) {
                calls.uploads.push({
                    bytes: new Uint8Array(
                        await new Response(body).arrayBuffer(),
                    ),
                    input,
                });
                if (uploadError) throw new Error(uploadError);
                return {
                    url: `https://media.pollinations.ai/${input.id}`,
                    expiresAt: "2027-01-20T12:00:00.000Z",
                };
            },
        },
    };
    const worker = createWorker({
        launch: async () => {
            calls.launches += 1;
            if (launchError) throw new Error(launchError);
            return {
                newPage: async () => page,
                close: async () => {
                    calls.closed += 1;
                },
            };
        },
        libraries: { vega: "VEGA", vegaLite: "VEGA_LITE", mermaid: "MERMAID" },
        ...(renderTimeoutMs === undefined ? {} : { renderTimeoutMs }),
    });
    return { calls, env, worker };
}

async function connect({ worker, env, calls }) {
    const client = new Client(
        { name: "visuals-mcp-test", version: "0.0.1" },
        { capabilities: {} },
    );
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://visuals.internal"), {
            fetch: async (input, init) => {
                const request =
                    input instanceof Request ? input : new Request(input, init);
                const response = await worker.fetch(request, env);
                calls.responses.push(response.clone());
                return response;
            },
        }),
    );
    return client;
}

const lastUsage = (calls) => calls.responses.at(-1).headers;

test("a chart renders offline, is hosted, and bills its browser time", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: {
            spec: { data: { values: [{ a: 1 }] }, mark: "bar" },
        },
    });

    const { calls } = harness;
    assert.deepEqual(calls.scripts, ["VEGA", "VEGA_LITE"]);
    assert.deepEqual(calls.requests, [
        ["continue", "about:blank"],
        ["abort", "https://example.com/data"],
    ]);
    assert.deepEqual(calls.uploads[0].bytes, PNG);
    assert.match(calls.uploads[0].input.id, /^[a-f0-9]{64}$/);
    assert.equal(calls.uploads[0].input.contentType, "image/png");
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: `https://media.pollinations.ai/${calls.uploads[0].input.id}`,
        name: "renderChart",
        mimeType: "image/png",
    });
    assert.equal(
        JSON.parse(result.content[1].text).expiresAt,
        "2027-01-20T12:00:00.000Z",
    );
    const usage = lastUsage(calls);
    assert.equal(
        usage.get(MCP_USAGE_HEADERS.adjustmentId),
        "cloudflare.browser_run.v1",
    );
    assert.equal(usage.get(MCP_USAGE_HEADERS.status), "200");
    assert.ok(Number(usage.get(MCP_USAGE_HEADERS.adjustmentUnits)) >= 0);
    assert.equal(calls.closed, 1);
});

test("a drawing error returns the library's message, bills, and uploads nothing", async () => {
    const harness = createHarness({
        evaluateError: "Parse error on line 2: unexpected token",
    });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderDiagram",
        arguments: { source: "flowchart LR\n  A -->" },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Parse error on line 2/);
    assert.deepEqual(harness.calls.scripts, ["MERMAID"]);
    assert.equal(harness.calls.uploads.length, 0);
    assert.equal(lastUsage(harness.calls).get(MCP_USAGE_HEADERS.status), "422");
    assert.equal(harness.calls.closed, 1);
});

test("a chart that loads data from a URL is refused before a browser starts", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: {
            spec: {
                data: { url: "https://example.com/data.csv" },
                mark: "bar",
            },
        },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /data\.values/);
    assert.equal(harness.calls.launches, 0);
});

test("nested data.url in layer and facet specs is refused before a browser starts", async () => {
    for (const spec of [
        {
            layer: [
                {
                    data: { url: "https://example.com/data.csv" },
                    mark: "bar",
                },
            ],
        },
        {
            facet: { field: "a" },
            spec: {
                data: { url: "https://example.com/data.csv" },
                mark: "bar",
                encoding: { x: { field: "a", type: "nominal" } },
            },
        },
    ]) {
        const harness = createHarness();
        const client = await connect(harness);
        const result = await client.callTool({
            name: "renderChart",
            arguments: { spec },
        });

        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /data\.values/);
        assert.equal(harness.calls.launches, 0);
    }
});

test("a table renders from plain strings with no libraries loaded", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    await client.callTool({
        name: "renderTable",
        arguments: { headers: ["Model"], rows: [["flux"], ["gpt"]] },
    });

    assert.deepEqual(harness.calls.scripts, []);
    assert.equal(harness.calls.uploads.length, 1);
});

test("a right-to-left table keeps the caller's column order in the drawing input", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const table = {
        direction: "rtl",
        title: "نتایج",
        headers: ["مدل", "زمان"],
        rows: [["Flux 2", "1.5 s"]],
    };
    const result = await client.callTool({
        name: "renderTable",
        arguments: table,
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(harness.calls.drawInput, table);
    assert.equal(harness.calls.uploads.length, 1);
});

test("an invalid table direction is rejected before browser launch", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderTable",
        arguments: { direction: "sideways", headers: ["A"], rows: [["1"]] },
    });

    assert.equal(result.isError, true);
    assert.equal(harness.calls.launches, 0);
});

const charge = (calls) => {
    const usage = lastUsage(calls);
    return {
        status: usage.get(MCP_USAGE_HEADERS.status),
        cost: Number(usage.get(MCP_USAGE_HEADERS.cost)),
        seconds: Number(usage.get(MCP_USAGE_HEADERS.adjustmentUnits)),
    };
};
const CHART = { spec: { data: { values: [{ a: 1 }] }, mark: "bar" } };

test("a browser Cloudflare refuses to start costs nothing", async () => {
    const harness = createHarness({ launchError: "Rate limit exceeded" });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Renderer unavailable/);
    assert.deepEqual(charge(harness.calls), {
        status: "503",
        cost: 0,
        seconds: 0,
    });
});

test("an image too large to capture is refused with how to split it, and bills the drawing", async () => {
    const harness = createHarness({ box: { width: 6000, height: 300 } });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /6000x300 px.*Split it/s);
    assert.equal(harness.calls.uploads.length, 0);
    assert.equal(charge(harness.calls).status, "422");
    assert.equal(harness.calls.closed, 1);
});

test("an image storage cannot keep is reported as failed and costs nothing", async () => {
    const harness = createHarness({ uploadError: "R2 unavailable" });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Image storage failed/);
    assert.deepEqual(charge(harness.calls), {
        status: "502",
        cost: 0,
        seconds: 0,
    });
    assert.equal(harness.calls.closed, 1);
});

test("a table row wider than its headers is refused before a browser starts", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderTable",
        arguments: { headers: ["Model"], rows: [["flux", "extra"]] },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /more cells than there are headers/);
    assert.equal(harness.calls.launches, 0);
});

test("a browser lost while drawing is a renderer failure and costs nothing", async () => {
    const harness = createHarness({ disconnect: true });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Rendering failed: .*Target closed/);
    assert.deepEqual(charge(harness.calls), {
        status: "502",
        cost: 0,
        seconds: 0,
    });
    assert.equal(harness.calls.closed, 1);
});

// Puppeteer's page.evaluate() has no timeout of its own (setDefaultTimeout
// covers waits and navigations only; the CDP protocol timeout defaults to
// 180 s), so the Worker must enforce its render deadline itself.
test("a drawing that exceeds the render deadline is cut off at the deadline and billed", {
    timeout: 3_000,
}, async () => {
    const harness = createHarness({ evaluateHang: true, renderTimeoutMs: 40 });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /longer than .* seconds/);
    const usage = charge(harness.calls);
    assert.equal(usage.status, "422");
    assert.ok(usage.seconds > 0, "the open browser time is billed");
    assert.ok(usage.cost > 0, "the timeout is billed, not free");
    assert.equal(harness.calls.uploads.length, 0);
    assert.equal(harness.calls.closed, 1);
});
