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
// message the page returns for a bad spec or Mermaid source; `disconnect`
// rejects the drawing call the way a lost browser does; `box` is the drawn
// element's size; `launchError` and `uploadError` fail those steps.
function createHarness({
    evaluateError,
    disconnect,
    box = { width: 600, height: 400 },
    launchError,
    uploadError,
    content = { width: 1440, height: 900 },
    tileBytes = () => PNG.byteLength,
    hang,
    pageError,
} = {}) {
    const calls = {
        launches: 0,
        closed: 0,
        scripts: [],
        styles: [],
        viewports: [],
        inputs: [],
        clips: [],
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
            if (event === "pageerror") {
                calls.pageErrorHandlers = [
                    ...(calls.pageErrorHandlers ?? []),
                    handler,
                ];
                return;
            }
            assert.equal(event, "request");
            for (const url of ["about:blank", "https://example.com/data"]) {
                handler({
                    url: () => url,
                    continue: () => calls.requests.push(["continue", url]),
                    abort: () => calls.requests.push(["abort", url]),
                });
            }
        },
        async setViewport(viewport) {
            calls.viewports.push(viewport);
        },
        async setContent(html) {
            calls.html = html;
        },
        async addScriptTag({ content }) {
            calls.scripts.push(content);
        },
        async addStyleTag({ content }) {
            calls.styles.push(content);
        },
        async evaluate(draw, input) {
            if (disconnect) throw new Error("Protocol error: Target closed");
            if (draw.name === "measureContent") return content;
            calls.inputs.push(input);
            if (hang) await new Promise(() => {});
            if (pageError) {
                for (const h of calls.pageErrorHandlers)
                    h({ message: pageError });
            }
            return evaluateError;
        },
        async screenshot({ clip }) {
            calls.clips.push(clip);
            return new Uint8Array(tileBytes(clip));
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
                return { url: `https://media.pollinations.ai/${input.id}` };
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
        libraries: {
            vega: "VEGA",
            vegaLite: "VEGA_LITE",
            mermaid: "MERMAID",
            katex: "KATEX",
            katexCss: "KATEX_CSS",
            react: "REACT",
            reactDom: "REACT_DOM",
            babel: "BABEL",
            lucide: "LUCIDE",
            tailwind: "TAILWIND",
        },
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

test("a large image is scaled down, and one too large to read is refused with how to split it", async () => {
    const wide = createHarness({ box: { width: 6000, height: 300 } });
    const ok = await (await connect(wide)).callTool({
        name: "renderChart",
        arguments: CHART,
    });
    assert.notEqual(ok.isError, true);
    assert.equal(wide.calls.clips[0].scale, 0.5);
    assert.equal(JSON.parse(ok.content.at(-1).text).scaledTo, 0.5);

    const harness = createHarness({ box: { width: 20000, height: 300 } });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: CHART,
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /20000x300 px.*Split it/s);
    assert.equal(harness.calls.uploads.length, 0);
    assert.equal(charge(harness.calls).status, "422");
    assert.equal(harness.calls.closed, 1);
});

test("a render past the deadline is cut off, closes the browser and bills its seconds", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = createHarness({ hang: true });
    const client = await connect(harness);
    const pending = client.callTool({ name: "renderChart", arguments: CHART });
    for (let i = 0; i < 50 && !harness.calls.inputs.length; i++) {
        await new Promise((r) => setImmediate(r));
    }
    t.mock.timers.tick(30_000);
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /exceeded 30 s/);
    assert.equal(harness.calls.closed, 1);
    assert.equal(charge(harness.calls).status, "504");
    assert.ok(charge(harness.calls).seconds >= 30);
});

test("a chart over 100 rows or a heatmap over 2,500 cells is refused with how to shrink it", async () => {
    const rows = (n) => Array.from({ length: n }, (_, i) => ({ x: i, y: i }));
    const harness = createHarness();
    const client = await connect(harness);
    const call = (spec) =>
        client.callTool({ name: "renderChart", arguments: { spec } });
    const many = await call({ data: { values: rows(101) }, mark: "line" });
    assert.equal(many.isError, true);
    assert.match(many.content[0].text, /at most 100 marks\. Aggregate first/);
    const dense = await call({ data: { values: rows(2501) }, mark: "rect" });
    assert.match(dense.content[0].text, /2500/);
    const fine = await call({ data: { values: rows(2500) }, mark: "rect" });
    assert.notEqual(fine.isError, true);
    const bad = await call("not an object");
    assert.match(bad.content[0].text, /Vega-Lite spec object/);
    assert.equal(harness.calls.launches, 1);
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

const textOf = (result) => JSON.parse(result.content.at(-1).text);

test("renderMath loads KaTeX and its fonts, passes the formula whole, and defaults to display mode", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const latex = "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}";
    const result = await client.callTool({
        name: "renderMath",
        arguments: { latex },
    });

    assert.deepEqual(harness.calls.scripts, ["KATEX"]);
    assert.deepEqual(harness.calls.styles, ["KATEX_CSS"]);
    assert.deepEqual(harness.calls.inputs, [{ latex, displayMode: true }]);
    assert.match(textOf(result).url, /^https:\/\/media\.pollinations\.ai\//);
    assert.equal(result.content[0].type, "resource_link");
    const inline = await client.callTool({
        name: "renderMath",
        arguments: { latex: "x^2", displayMode: false },
    });
    assert.equal(harness.calls.inputs.at(-1).displayMode, false);
    assert.equal(inline.isError, undefined);
});

test("renderMath returns a KaTeX parse error as 422 and bills the drawing", async () => {
    const harness = createHarness({
        evaluateError: "KaTeX parse error: Undefined control sequence: \\foo",
    });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderMath",
        arguments: { latex: "\\foo" },
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Undefined control sequence/);
    assert.equal(harness.calls.uploads.length, 0);
    assert.equal(charge(harness.calls).status, "422");
});

test("renderMath refuses math delimiters and code fences before a browser starts", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    for (const latex of ["$x$", "$$x$$", "\\[x\\]", "```latex\nx\n```"]) {
        const result = await client.callTool({
            name: "renderMath",
            arguments: { latex },
        });
        assert.equal(result.isError, true, latex);
        assert.match(result.content[0].text, /delimiters/);
    }
    assert.equal(harness.calls.launches, 0);
});

test("a table keeps per-column alignment and parses inline markup into styled spans", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    await client.callTool({
        name: "renderTable",
        arguments: {
            title: "Models",
            headers: ["**Name**", "Cost"],
            rows: [["`flux` and *fast* ***both*** __u__", "$1"]],
            align: ["left", "right"],
        },
    });

    const [input] = harness.calls.inputs;
    assert.deepEqual(input.aligns, ["left", "right"]);
    assert.deepEqual(input.headers[0], [{ text: "Name", bold: true }]);
    assert.deepEqual(input.rows[0][0], [
        { text: "flux", code: true },
        { text: " and " },
        { text: "fast", italic: true },
        { text: " " },
        { text: "both", bold: true, italic: true },
        { text: " " },
        { text: "u", underline: true },
    ]);
});

test("a table turns links into numbered references and returns them", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderTable",
        arguments: {
            headers: ["Site"],
            rows: [
                ["[docs](https://www.example.com/a)"],
                ["https://www.example.com/a and https://b.org/x"],
            ],
        },
    });

    const [input] = harness.calls.inputs;
    assert.equal(input.rows[0][0][0].text, "[1] (example.com)");
    assert.equal(input.rows[1][0][0].text, "[1] (example.com) and [2] (b.org)");
    assert.deepEqual(textOf(result).links, [
        "https://www.example.com/a",
        "https://b.org/x",
    ]);
});

test("a long table is paginated 50 rows a page in one browser and returns every page in order", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const rows = Array.from({ length: 120 }, (_, i) => [String(i)]);
    const result = await client.callTool({
        name: "renderTable",
        arguments: { title: "Big", headers: ["n"], rows },
    });

    assert.deepEqual(
        harness.calls.inputs.map((input) => [input.title, input.rows.length]),
        [
            ["Big · 1/3", 50],
            ["Big · 2/3", 50],
            ["Big · 3/3", 20],
        ],
    );
    assert.equal(harness.calls.launches, 1);
    assert.equal(harness.calls.closed, 1);
    assert.equal(
        result.content.filter((c) => c.type === "resource_link").length,
        3,
    );
    assert.equal(textOf(result).urls.length, 3);
    assert.equal(textOf(result).url, textOf(result).urls[0]);
});

test("a table accepts the old renderer's 500 rows but not more, and 30 columns", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const ok = await client.callTool({
        name: "renderTable",
        arguments: {
            headers: Array.from({ length: 30 }, (_, i) => `h${i}`),
            rows: Array.from({ length: 500 }, () => ["x"]),
        },
    });
    assert.equal(ok.isError, undefined);
    assert.equal(textOf(ok).urls.length, 10);
    const tooMany = await client.callTool({
        name: "renderTable",
        arguments: {
            headers: ["n"],
            rows: Array.from({ length: 501 }, () => ["x"]),
        },
    });
    assert.equal(tooMany.isError, true);
});

const STUDIO = "function Visual() { return <div className='p-4'>hi</div>; }";

test("renderStudio loads React, Babel, icons and Tailwind and captures at the requested viewport", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderStudio",
        arguments: { source: STUDIO, width: 800 },
    });

    assert.deepEqual(harness.calls.scripts, [
        "REACT",
        "REACT_DOM",
        "BABEL",
        "LUCIDE",
        "TAILWIND",
    ]);
    assert.deepEqual(harness.calls.viewports[0], {
        width: 800,
        height: 900,
        deviceScaleFactor: 1,
    });
    assert.deepEqual(harness.calls.requests, [
        ["continue", "about:blank"],
        ["abort", "https://example.com/data"],
    ]);
    assert.deepEqual(harness.calls.inputs[0], { source: STUDIO });
    assert.deepEqual(harness.calls.clips, [
        { x: 0, y: 0, width: 1440, height: 900 },
    ]);
    assert.equal(textOf(result).capture.images.length, 1);
});

test("renderStudio strips a code fence and refuses disallowed capabilities or a missing Visual", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    await client.callTool({
        name: "renderStudio",
        arguments: { source: `\`\`\`jsx\n${STUDIO}\n\`\`\`` },
    });
    assert.equal(harness.calls.inputs[0].source, STUDIO);

    for (const source of [
        `${STUDIO} fetch ("x")`,
        `${STUDIO} import("x")`,
        `${STUDIO} window["fetch"]`,
        `${STUDIO} fetch("x")`,
        `import x from "y"; ${STUDIO}`,
        `${STUDIO} <script>`,
        "const a = 1;",
    ]) {
        const result = await client.callTool({
            name: "renderStudio",
            arguments: { source },
        });
        assert.equal(result.isError, true, source);
    }
    assert.equal(harness.calls.launches, 1);
});

test("renderStudio halves a tile over the 20 MiB limit and returns the tiles in order", async () => {
    const big = 21 * 1024 * 1024;
    const harness = createHarness({
        content: { width: 1000, height: 4000 },
        tileBytes: ({ height }) => (height > 1000 ? big : 1000),
    });
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderStudio",
        arguments: { source: STUDIO },
    });

    assert.deepEqual(
        harness.calls.clips.map(({ y, height }) => [y, height]),
        [
            [0, 4000],
            [0, 2000],
            [0, 1000],
            [1000, 1000],
            [2000, 2000],
            [2000, 1000],
            [3000, 1000],
        ],
    );
    const { capture: meta, urls } = textOf(result);
    assert.equal(urls.length, 4);
    assert.deepEqual(
        meta.images.map(({ y }) => y),
        [0, 1000, 2000, 3000],
    );
});

test("renderStudio refuses content past the axis limit and a page that errors", async () => {
    const tall = createHarness({ content: { width: 1440, height: 20000 } });
    const result = await (await connect(tall)).callTool({
        name: "renderStudio",
        arguments: { source: STUDIO },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /each axis is limited to 16384px/);
    assert.equal(tall.calls.uploads.length, 0);
    assert.equal(charge(tall.calls).status, "422");

    const broken = createHarness({ evaluateError: "Visual is not defined" });
    const failed = await (await connect(broken)).callTool({
        name: "renderStudio",
        arguments: { source: STUDIO },
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Visual is not defined/);
});

test("renderStudio sets a CSP and reports page errors thrown while drawing", async () => {
    const harness = createHarness({ pageError: "boom" });
    const result = await (await connect(harness)).callTool({
        name: "renderStudio",
        arguments: { source: STUDIO },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Visual page error: boom/);
    assert.match(
        harness.calls.html,
        /Content-Security-Policy.*default-src 'none'/,
    );
});

test("charts accept the plain data shapes models send", async () => {
    const shapes = [
        { Text: 60, Image: 40 },
        [
            { label: "Text", value: 60 },
            { label: "Image", value: 40 },
        ],
        { labels: ["Text", "Image"], data: [60, 40] },
        [
            ["k", "v"],
            ["Text", "60"],
            ["Image", "40"],
        ],
        "| k | v |\n|---|---|\n| Text | 60 |\n| Image | 40 |",
        "k,v\nText,60\nImage,40",
        '{"Text":60,"Image":40}',
    ];
    for (const spec of shapes) {
        const harness = createHarness();
        const client = await connect(harness);
        const result = await client.callTool({
            name: "renderChart",
            arguments: { spec },
        });
        assert.notEqual(result.isError, true, JSON.stringify(spec));
        const drawn = harness.calls.inputs[0].spec;
        assert.equal(drawn.layer[0].mark, "bar");
        assert.deepEqual(
            drawn.data.values.map((r) => [r.label, r.value]),
            [
                ["Text", 60],
                ["Image", 40],
            ],
        );
    }
});

test("a pie type and multi-series datasets are drawn", async () => {
    const harness = createHarness();
    const client = await connect(harness);
    await client.callTool({
        name: "renderChart",
        arguments: {
            spec: {
                type: "line",
                labels: ["a", "b"],
                datasets: [
                    { label: "x", values: [1, 2] },
                    { label: "y", data: [3, 4] },
                ],
            },
        },
    });
    const drawn = harness.calls.inputs[0].spec;
    assert.equal(drawn.mark, "line");
    assert.equal(drawn.data.values.length, 4);
    assert.equal(drawn.encoding.color.field, "series");
});

test("tables accept dict lists, list-of-lists, strings and numeric cells", async () => {
    const want = [
        ["a", "1"],
        ["b", "2"],
    ];
    const args = [
        {
            rows: [
                { k: "a", v: 1 },
                { k: "b", v: 2 },
            ],
        },
        {
            data: [
                ["k", "v"],
                ["a", 1],
                ["b", 2],
            ],
        },
        { data: "k,v\na,1\nb,2" },
        { data: "| k | v |\n|---|---|\n| a | 1 |\n| b | 2 |" },
        {
            headers: ["k", "v"],
            rows: [
                ["a", 1],
                ["b", 2],
            ],
        },
        {
            columns: ["k", "v"],
            data: [
                ["a", 1],
                ["b", 2],
            ],
        },
    ];
    for (const a of args) {
        const harness = createHarness();
        const client = await connect(harness);
        const result = await client.callTool({
            name: "renderTable",
            arguments: a,
        });
        assert.notEqual(result.isError, true, JSON.stringify(a));
        const [input] = harness.calls.inputs;
        assert.deepEqual(
            input.rows.map((r) => r.map((c) => c[0].text)),
            want,
            JSON.stringify(a),
        );
    }
});

test("a large diagram gets a wider, taller viewport; LR flowcharts stay 800 high", async () => {
    const { diagramViewport } = await import("./worker.js");
    const big = `flowchart TD\n${"A --> B\n".repeat(40)}`;
    const v = diagramViewport(big);
    assert.ok(v.width > 1280 && v.height > 800);
    assert.equal(diagramViewport(big.replace("TD", "LR")).height, 800);
    assert.equal(diagramViewport("flowchart TD\nA-->B").width, 1100);
});

// Old Polli chart behaviours, on the plain-data path.
async function drawnSpec(spec) {
    const harness = createHarness();
    const client = await connect(harness);
    const result = await client.callTool({
        name: "renderChart",
        arguments: { spec },
    });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return harness.calls.inputs[0].spec;
}

test("plain data past 100 points is bucket-summed per series", async () => {
    const labels = Array.from({ length: 250 }, (_, i) => `d${i}`);
    const drawn = await drawnSpec({
        type: "line",
        labels,
        datasets: [
            { label: "a", values: labels.map(() => 1) },
            { label: "b", values: labels.map(() => 2) },
        ],
    });
    const a = drawn.data.values.filter((r) => r.series === "a");
    assert.equal(a.length, 50);
    assert.deepEqual(a[0], { label: "d0–d4", series: "a", value: 5 });
    assert.equal(
        drawn.data.values.filter((r) => r.series === "b")[0].value,
        10,
    );
});

test("a histogram bins raw values automatically instead of refusing many rows", async () => {
    const drawn = await drawnSpec({
        type: "histogram",
        values: Array.from({ length: 400 }, (_, i) => i % 50),
    });
    assert.equal(drawn.data.values.length, 400);
    assert.equal(drawn.encoding.x.bin.maxbins, 20);
    assert.equal(drawn.encoding.y.aggregate, "count");
});

test("pie slices under 2% merge into Other", async () => {
    const drawn = await drawnSpec({
        type: "pie",
        data: { big: 90, mid: 8, a: 1, b: 0.5 },
    });
    assert.deepEqual(
        drawn.data.values.map((r) => [r.label, r.value]),
        [
            ["big", 90],
            ["mid", 8],
            ["Other", 1.5],
        ],
    );
});

test("single-series bars are sign-coloured and value-labelled", async () => {
    const drawn = await drawnSpec({ data: { up: 5, down: -3 } });
    const [bars, labels] = drawn.layer;
    assert.equal(bars.encoding.color.condition.test, "datum.value >= 0");
    assert.equal(labels.mark.type, "text");
    assert.equal(labels.encoding.text.field, "value");
});

test("a single line notes its last value", async () => {
    const drawn = await drawnSpec({ type: "line", data: { a: 1, b: 2, c: 3 } });
    const note = drawn.layer[1];
    assert.deepEqual(note.data.values, [{ label: "c", value: 3 }]);
    assert.equal(note.mark.type, "text");
});

test("options.caption adds a footnote layer", async () => {
    const drawn = await drawnSpec({
        data: { a: 1, b: 2 },
        options: { caption: "Source: test" },
    });
    assert.equal(drawn.layer.at(-1).mark.text, "Source: test");
});
