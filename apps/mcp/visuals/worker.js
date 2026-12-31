import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { VISUALS_BROWSER_PRICE_PER_SECOND } from "../../../shared/registry/mcp.ts";

const ADJUSTMENT_ID = "cloudflare.browser_run.v1";
const RENDER_TIMEOUT_MS = 30_000;
// How long to wait for browser.close() before giving up on it. The browser
// time is measured after this wait, so it must be bounded for the receipt
// to be written at all.
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_TABLE_ROWS = 60;
const MAX_TABLE_COLUMNS = 12;
// In CSS pixels. At deviceScaleFactor 2 the PNG is at most 4,000 px a side
// and 10 million px in all.
const MAX_IMAGE_SIDE = 2_000;
const MAX_IMAGE_AREA = 2_500_000;

// Polli's Discord-dark palette; the series order is colour-blind safe on the
// dark surface.
const DARK = {
    bg: "#0d0d0d",
    surface: "#1a1a19",
    grid: "#2c2c2a",
    border: "#383835",
    text: "#ffffff",
    muted: "#c3c2b7",
    series: [
        "#3987e5",
        "#d95926",
        "#199e70",
        "#c98500",
        "#d55181",
        "#008300",
        "#9085e9",
        "#e66767",
    ],
};

// Defaults under the caller's own `config`, which Vega-Lite applies on top.
const VEGA_LITE_CONFIG = {
    background: DARK.bg,
    padding: 16,
    font: "Inter, Helvetica, Arial, sans-serif",
    view: {
        fill: DARK.surface,
        stroke: null,
        continuousWidth: 560,
        continuousHeight: 320,
    },
    title: {
        color: DARK.text,
        fontSize: 18,
        fontWeight: "bold",
        anchor: "start",
        offset: 12,
    },
    axis: {
        domainColor: DARK.border,
        gridColor: DARK.grid,
        tickColor: DARK.border,
        labelColor: DARK.muted,
        titleColor: DARK.text,
        labelFontSize: 11,
        titleFontSize: 12,
    },
    legend: { labelColor: DARK.text, titleColor: DARK.text },
    header: { labelColor: DARK.text, titleColor: DARK.text },
    range: { category: DARK.series },
    mark: { color: DARK.series[0] },
    // Value labels (text marks) default to black, unreadable on the dark view.
    text: { color: DARK.text },
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:${DARK.bg};color:${DARK.text};font-family:Inter,Helvetica,Arial,sans-serif}
#out{display:inline-block;padding:16px}
h1{font-size:18px;margin:0 0 12px}
table{border-collapse:collapse;font-size:14px}
th,td{border:1px solid ${DARK.border};padding:6px 12px;text-align:left;vertical-align:top;max-width:360px;overflow-wrap:anywhere}
th{background:${DARK.surface};font-weight:600}
td{color:${DARK.muted}}
</style></head><body><div id="out"></div></body></html>`;

class ToolFailure extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// Puppeteer's page.evaluate() and screenshot() take no timeout:
// setDefaultTimeout covers waits and navigations only, and the CDP protocol
// timeout defaults to 180 s (the Cloudflare launch() does not forward
// protocolTimeout). Racing the drawing against the render deadline keeps that
// deadline real, so input that keeps the browser busy cannot pin a shared
// browser for minutes. The same race bounds browser.close().
async function within(promise, ms, timedOut) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timedOut), ms);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// The functions below run inside the browser page, not in the Worker. Each
// returns the library's message when the caller's input cannot be drawn, so
// a rejected evaluate() always means the browser itself failed.
async function drawChart({ spec, config }) {
    try {
        const compiled = vegaLite.compile(spec, { config }).spec;
        const view = new vega.View(vega.parse(compiled), { renderer: "none" });
        // Keep caller-controlled SVG in image mode, outside the page's DOM.
        const image = new Image();
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(await view.toSVG())}`;
        await image.decode();
        document.getElementById("out").append(image);
    } catch (error) {
        return String(error?.message ?? error);
    }
}

async function drawDiagram({ source, palette }) {
    try {
        mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: "dark",
            themeVariables: { background: palette.bg },
        });
        const { svg } = await mermaid.render("diagram", source);
        document.getElementById("out").innerHTML = svg;
    } catch (error) {
        return String(error?.message ?? error);
    }
}

function drawTable({ title, headers, rows }) {
    const out = document.getElementById("out");
    if (title) {
        const heading = document.createElement("h1");
        heading.textContent = title;
        out.append(heading);
    }
    const table = document.createElement("table");
    const addRow = (cells, tag) => {
        const row = table.insertRow();
        for (const cell of cells) {
            const element = document.createElement(tag);
            element.textContent = cell;
            row.append(element);
        }
    };
    addRow(headers, "th");
    for (const row of rows) addRow(row, "td");
    out.append(table);
}

// Draws into #out on a page that can load nothing from the network and
// returns a PNG of it.
async function capture(browser, deps, scripts, draw, input, timeoutMs) {
    const page = await browser.newPage();
    page.setDefaultTimeout(RENDER_TIMEOUT_MS);
    await page.setRequestInterception(true);
    page.on("request", (request) =>
        request.url() === "about:blank" ? request.continue() : request.abort(),
    );
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
    await page.setContent(PAGE);
    for (const name of scripts) {
        await page.addScriptTag({ content: deps.libraries[name] });
    }
    // From here the caller's input sets the cost: a drawing or capture still
    // running at the deadline is a 422, billed like any other. A stall in the
    // setup above is the renderer's own failure and stays an unbilled 502.
    return within(
        drawAndCapture(page, draw, input),
        timeoutMs,
        new ToolFailure(
            422,
            `Rendering took longer than ${timeoutMs / 1000} seconds. Simplify the input (fewer rows, facets, marks or nodes) and try again.`,
        ),
    );
}

async function drawAndCapture(page, draw, input) {
    // The library's own message names the bad field or line.
    const inputError = await page.evaluate(draw, input);
    if (inputError) throw new ToolFailure(422, inputError);
    // An element screenshot is not clipped to the viewport, so a wide facet
    // grid or a long table is measured before it is captured.
    const element = await page.$("#out");
    const { width, height } = await element.boundingBox();
    if (
        width > MAX_IMAGE_SIDE ||
        height > MAX_IMAGE_SIDE ||
        width * height > MAX_IMAGE_AREA
    ) {
        throw new ToolFailure(
            422,
            `The image would be ${Math.ceil(width)}x${Math.ceil(height)} px, larger than ${MAX_IMAGE_SIDE} px a side or ${MAX_IMAGE_AREA.toLocaleString("en")} px in all. Split it into several visuals, or use fewer facets, categories or rows.`,
        );
    }
    return element.screenshot({ type: "png" });
}

async function host(env, tool, png) {
    const bytes = new Uint8Array(png);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    try {
        return await env.MEDIA.upload(new Response(bytes).body, {
            // The same picture always gets the same URL.
            id: [...new Uint8Array(digest)]
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join(""),
            contentType: "image/png",
            fileName: `${tool}.png`,
            size: bytes.byteLength,
        });
    } catch (error) {
        throw new ToolFailure(502, `Image storage failed: ${error.message}`);
    }
}

// Bills the time a browser was open when it produced the image, or when the
// caller's own input could not be drawn (422). A browser that never started,
// a crash, and an image storage could not keep cost the caller nothing. The
// receipt is written last, so it carries the call's real outcome.
async function render(env, deps, reportUsage, tool, scripts, draw, input) {
    // Tests shorten the deadline; production uses RENDER_TIMEOUT_MS.
    const timeoutMs = deps.renderTimeoutMs ?? RENDER_TIMEOUT_MS;
    let browserMs = 0;
    let image;
    let failure;
    try {
        const browser = await deps.launch(env).catch((error) => {
            throw new ToolFailure(
                503,
                `Renderer unavailable: ${error.message}`,
            );
        });
        const openedAt = Date.now();
        let png;
        try {
            png = await capture(browser, deps, scripts, draw, input, timeoutMs);
        } finally {
            await within(
                browser.close().catch(() => undefined),
                CLOSE_TIMEOUT_MS,
                new Error("browser.close() timed out"),
            ).catch(() => undefined);
            browserMs = Date.now() - openedAt;
        }
        image = await host(env, tool, png);
    } catch (error) {
        failure =
            error instanceof ToolFailure
                ? error
                : new ToolFailure(502, `Rendering failed: ${error.message}`);
    }

    const seconds = !failure || failure.status === 422 ? browserMs / 1000 : 0;
    reportUsage({
        cost: seconds * VISUALS_BROWSER_PRICE_PER_SECOND,
        tool,
        status: failure?.status ?? 200,
        adjustmentId: ADJUSTMENT_ID,
        adjustmentUnits: seconds,
        error: failure?.message,
    });
    if (failure) throw failure;
    return {
        content: [
            {
                type: "resource_link",
                uri: image.url,
                name: tool,
                mimeType: "image/png",
            },
            {
                type: "text",
                text: JSON.stringify({
                    url: image.url,
                    expiresAt: image.expiresAt,
                }),
            },
        ],
    };
}

const BILLING = `Billed at $${VISUALS_BROWSER_PRICE_PER_SECOND.toFixed(8)} per second of browser time, usually 3 to 6 seconds.`;

function buildServer(env, deps, reportUsage) {
    const server = new McpServer(
        { name: "pollinations-visuals-mcp", version: "0.1.0" },
        {
            instructions:
                "Render charts, diagrams and tables as PNG images hosted on media.pollinations.ai, and show the returned link to the user. Use these tools instead of Markdown tables or Mermaid code blocks when the reply goes somewhere that does not render them, such as Discord. Data must be inline: the renderer has no network access.",
            capabilities: { tools: {} },
        },
    );
    server.registerTool(
        "renderChart",
        {
            description: `Render a Vega-Lite v6 chart as a PNG and return its hosted link. Any Vega-Lite mark works: bar, line, area, point, arc (pie and donut), rect (heatmap), boxplot, layered and faceted charts. Put the rows in data.values; data.url cannot load. A dark theme applies unless spec.config overrides it. ${BILLING}`,
            inputSchema: z.object({
                spec: z
                    .looseObject({ data: z.looseObject({}).optional() })
                    .superRefine((spec, ctx) => {
                        const path = findDataUrl(spec);
                        if (path) {
                            ctx.addIssue({
                                code: "custom",
                                message: DATA_URL_ERROR,
                                path,
                            });
                        }
                    })
                    .describe(
                        'Vega-Lite spec, e.g. {"title":"Requests","data":{"values":[{"model":"flux","n":120}]},"mark":"bar","encoding":{"x":{"field":"model","type":"nominal"},"y":{"field":"n","type":"quantitative"}}}.',
                    ),
            }),
        },
        ({ spec }) =>
            render(
                env,
                deps,
                reportUsage,
                "renderChart",
                ["vega", "vegaLite"],
                drawChart,
                { spec, config: VEGA_LITE_CONFIG },
            ),
    );
    server.registerTool(
        "renderDiagram",
        {
            description: `Render Mermaid source as a PNG and return its hosted link. Any Mermaid type works: flowchart, sequenceDiagram, classDiagram, stateDiagram, erDiagram, gantt, pie, mindmap, timeline, gitGraph. A syntax error is returned with the line it is on. ${BILLING}`,
            inputSchema: z.object({
                source: z
                    .string()
                    .min(1)
                    .max(20_000)
                    .describe(
                        "Mermaid source without code fences, e.g. flowchart LR\\n  A --> B",
                    ),
            }),
        },
        ({ source }) =>
            render(
                env,
                deps,
                reportUsage,
                "renderDiagram",
                ["mermaid"],
                drawDiagram,
                { source, palette: DARK },
            ),
    );
    server.registerTool(
        "renderTable",
        {
            description: `Render a table as a PNG and return its hosted link. At most ${MAX_TABLE_ROWS} rows and ${MAX_TABLE_COLUMNS} columns; split or summarize larger tables. ${BILLING}`,
            inputSchema: z
                .object({
                    title: z.string().max(200).optional(),
                    headers: z
                        .array(z.string().max(200))
                        .min(1)
                        .max(MAX_TABLE_COLUMNS),
                    rows: z
                        .array(z.array(z.string().max(1000)))
                        .min(1)
                        .max(MAX_TABLE_ROWS),
                })
                .refine(
                    ({ headers, rows }) =>
                        rows.every((row) => row.length <= headers.length),
                    {
                        message:
                            "A row has more cells than there are headers. Add a header for each column.",
                        path: ["rows"],
                    },
                ),
        },
        (input) =>
            render(env, deps, reportUsage, "renderTable", [], drawTable, input),
    );
    return server;
}

const DATA_URL_ERROR =
    "data.url cannot load: the renderer has no network access. Put the rows in data.values.";

const SPEC_ARRAY_KEYS = ["layer", "concat", "hconcat", "vconcat"];

// Path to the first data.url in a spec, its layers, concats, facet/repeat
// spec, or named datasets. Composition children and spec arrays are walked,
// but inline row values (data.values) are never inspected, so ordinary rows
// that happen to contain a `data.url` field stay accepted.
function findDataUrl(spec, path = []) {
    if (!spec || typeof spec !== "object") return null;
    if (Array.isArray(spec)) {
        for (const [index, child] of spec.entries()) {
            const found = findDataUrl(child, [...path, index]);
            if (found) return found;
        }
        return null;
    }
    if (typeof spec.data === "string") {
        return [...path, "data"];
    }
    if (
        spec.data &&
        typeof spec.data === "object" &&
        !Array.isArray(spec.data) &&
        spec.data.url !== undefined
    ) {
        return [...path, "data", "url"];
    }
    // Named datasets are Data objects, not row values, so their url loads.
    if (
        spec.datasets &&
        typeof spec.datasets === "object" &&
        !Array.isArray(spec.datasets)
    ) {
        for (const [name, data] of Object.entries(spec.datasets)) {
            if (typeof data === "string") {
                return [...path, "datasets", name];
            }
            if (
                data &&
                typeof data === "object" &&
                !Array.isArray(data) &&
                data.url !== undefined
            ) {
                return [...path, "datasets", name, "url"];
            }
        }
    }
    for (const key of SPEC_ARRAY_KEYS) {
        if (!Array.isArray(spec[key])) continue;
        for (const [index, child] of spec[key].entries()) {
            const found = findDataUrl(child, [...path, key, index]);
            if (found) return found;
        }
    }
    if (spec.spec !== undefined) {
        const found = findDataUrl(spec.spec, [...path, "spec"]);
        if (found) return found;
    }
    for (const key of ["facet", "repeat"]) {
        if (
            spec[key] &&
            typeof spec[key] === "object" &&
            !Array.isArray(spec[key]) &&
            spec[key].spec !== undefined
        ) {
            const found = findDataUrl(spec[key].spec, [...path, key, "spec"]);
            if (found) return found;
        }
    }
    return null;
}

/**
 * @param {{ launch: (env: any) => Promise<any>, libraries: Record<string, string> }} deps
 */
export function createWorker(deps) {
    return {
        async fetch(request, env) {
            if (new URL(request.url).pathname !== "/") {
                return new Response("Not found", { status: 404 });
            }
            const requestBody = await readMcpRequestBody(
                request,
                readRequestBody,
            );
            if (requestBody instanceof Response) return requestBody;

            let usage;
            const handler = createMcpHandler(
                () =>
                    buildServer(env, deps, (reported) => {
                        usage = reported;
                    }),
                { onerror: () => console.error("MCP transport failed") },
            );
            const response = await handler.fetch(request, requestBody);
            // Read the body first: the tool may finish while it streams, and
            // its usage must be on the headers.
            const body = await response.arrayBuffer();
            return withMcpUsageHeaders(new Response(body, response), usage);
        },
    };
}
