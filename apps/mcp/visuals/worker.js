import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { VISUALS_BROWSER_PRICE_PER_SECOND } from "../../../shared/registry/mcp.ts";
import { coerceChartSpec, coerceTableInput } from "./coerce.js";

const ADJUSTMENT_ID = "cloudflare.browser_run.v1";
const RENDER_TIMEOUT_MS = 30_000;
// Old Polli paginated tables at 50 rows a page, 10 pages, with no column cap
// (the image-size guard below bounds the width instead).
const TABLE_ROWS_PER_PAGE = 50;
const MAX_TABLE_PAGES = 10;
const MAX_TABLE_COLUMNS = 30;
const MAX_LATEX_CHARS = 5_000;
// Visual studio limits, as in old Polli.
const MAX_STUDIO_SOURCE = 20_000;
const MAX_STUDIO_AXIS = 16_384;
const MAX_STUDIO_PIXELS = 64_000_000;
const MAX_STUDIO_TILE_BYTES = 20 * 1024 * 1024;
const MAX_STUDIO_TILES = 10;
const MIN_STUDIO_TILE_HEIGHT = 128;
const STUDIO_FORBIDDEN =
    /\b(import|export|require|fetch|XMLHttpRequest)\b|<\/?(?:script|iframe|form)\b|javascript:/i;
// No network and no navigation; Babel's output and Tailwind need inline code
// and eval.
const STUDIO_CSP =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'unsafe-eval'; img-src data:";
// In CSS pixels. At deviceScaleFactor 2 the PNG is at most 6,000 px a side
// and 22.5 million px in all. A larger image is scaled down, not refused,
// until the text would be unreadable.
const MAX_IMAGE_SIDE = 3_000;
const MAX_IMAGE_AREA = 5_625_000;
const MIN_IMAGE_SCALE = 0.25;
// Old Polli's chart limits: 100 points, 2,500 heatmap cells.
const MAX_CHART_ROWS = 100;
const MAX_HEATMAP_CELLS = 2_500;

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
.katex{font-size:1.6em}.katex-display{margin:0}
.card{border:1px solid ${DARK.border};border-top:4px solid ${DARK.series[0]};border-radius:14px;overflow:hidden;background:${DARK.surface}}
h1{font-size:24px;margin:0 0 12px}
table{border-collapse:collapse;font-size:15px;line-height:1.35;width:100%}
th,td{border-top:1px solid ${DARK.border};padding:8px 16px;vertical-align:top;max-width:900px;overflow-wrap:anywhere}
th{background:#1f232b;color:#fff;font-weight:700;border-top:0}
td{color:#ebebe8}tbody tr:nth-child(even) td{background:#1f1f1e}
code{font-family:ui-monospace,Menlo,Consolas,monospace;background:#272725;padding:1px 5px;border-radius:4px}
</style></head><body><div id="out"></div></body></html>`;

class ToolFailure extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// The functions below run inside the browser page, not in the Worker. Each
// returns the library's message when the caller's input cannot be drawn, so
// a rejected evaluate() always means the browser itself failed.
async function drawChart({ spec, config }) {
    try {
        const compiled = vegaLite.compile(spec, { config }).spec;
        const view = new vega.View(vega.parse(compiled), { renderer: "none" });
        document.getElementById("out").innerHTML = await view.toSVG();
    } catch (error) {
        return String(error?.message ?? error);
    }
}

async function drawDiagram({ source, palette }) {
    try {
        mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: "base",
            fontFamily: "Noto Sans, ui-sans-serif, system-ui, sans-serif",
            flowchart: {
                curve: "basis",
                nodeSpacing: 54,
                rankSpacing: 70,
                padding: 18,
            },
            sequence: {
                diagramMarginX: 42,
                diagramMarginY: 28,
                actorMargin: 72,
                messageMargin: 42,
            },
            themeVariables: {
                background: palette.bg,
                primaryColor: "#1f232b",
                primaryTextColor: "#ffffff",
                primaryBorderColor: palette.series[0],
                secondaryColor: "#202a27",
                secondaryTextColor: "#ffffff",
                secondaryBorderColor: palette.series[2],
                tertiaryColor: "#29231b",
                tertiaryTextColor: "#ffffff",
                tertiaryBorderColor: palette.series[3],
                lineColor: "#898781",
                textColor: "#ffffff",
                mainBkg: palette.surface,
                nodeBorder: palette.series[0],
                clusterBkg: "#151515",
                clusterBorder: palette.border,
                edgeLabelBackground: palette.surface,
                fontSize: "17px",
            },
        });
        const { svg } = await mermaid.render("diagram", source);
        document.getElementById("out").innerHTML = svg;
    } catch (error) {
        return String(error?.message ?? error);
    }
}

function drawMath({ latex, displayMode }) {
    try {
        document.getElementById("out").innerHTML = katex.renderToString(latex, {
            displayMode,
            throwOnError: true,
            output: "html",
        });
    } catch (error) {
        return String(error?.message ?? error);
    }
}

// `headers` and `rows` hold cells as arrays of {text, bold, italic, code,
// underline} spans; the Worker parsed the inline markup.
function drawTable({ title, headers, rows, aligns }) {
    const out = document.getElementById("out");
    if (title) {
        const heading = document.createElement("h1");
        heading.textContent = title;
        out.append(heading);
    }
    const table = document.createElement("table");
    const addRow = (cells, tag, parent) => {
        const row = parent.insertRow();
        headers.forEach((_, index) => {
            const element = document.createElement(tag);
            element.style.textAlign = aligns[index] ?? "left";
            for (const span of cells[index] ?? []) {
                const node = document.createElement(
                    span.code ? "code" : "span",
                );
                node.textContent = span.text;
                if (span.bold) node.style.fontWeight = "700";
                if (span.italic) node.style.fontStyle = "italic";
                if (span.underline) node.style.textDecoration = "underline";
                element.append(node);
            }
            row.append(element);
        });
    };
    addRow(headers, "th", table.createTHead());
    const body = table.createTBody();
    for (const row of rows) addRow(row, "td", body);
    const card = document.createElement("div");
    card.className = "card";
    card.append(table);
    out.append(card);
}

// Model-written React JSX with Tailwind classes. Runs in the same networkless
// page; lucide icons are exposed as `Icons`, as lucide-react was.
async function drawStudio({ source }) {
    try {
        document.body.style.background = "#fff";
        const out = document.getElementById("out");
        out.style.cssText = "display:block;padding:0";
        const Icons = {};
        for (const [name, node] of Object.entries(lucide.icons)) {
            Icons[name] = (props) =>
                React.createElement(
                    "svg",
                    {
                        xmlns: "http://www.w3.org/2000/svg",
                        width: 24,
                        height: 24,
                        viewBox: "0 0 24 24",
                        fill: "none",
                        stroke: "currentColor",
                        strokeWidth: 2,
                        strokeLinecap: "round",
                        strokeLinejoin: "round",
                        ...props,
                    },
                    node.map(([tag, attrs], key) =>
                        React.createElement(tag, { ...attrs, key }),
                    ),
                );
        }
        const code = Babel.transform(source, { presets: ["react"] }).code;
        const Visual = new Function(
            "React",
            "Icons",
            `${code}
;return Visual;`,
        )(React, Icons);
        const root = ReactDOM.createRoot(out);
        // flushSync surfaces a render error here, not later in React.
        ReactDOM.flushSync(() => root.render(React.createElement(Visual)));
        // Tailwind's browser build styles the DOM after a mutation observer.
        await new Promise((resolve) =>
            requestAnimationFrame(() =>
                requestAnimationFrame(() => setTimeout(resolve, 300)),
            ),
        );
        if (out.childElementCount === 0) return "Visual root is blank.";
    } catch (error) {
        return String(error?.message ?? error);
    }
}

function measureContent() {
    const out = document.getElementById("out");
    const rect = out.getBoundingClientRect();
    return {
        width: Math.ceil(
            Math.max(
                document.documentElement.scrollWidth,
                document.body.scrollWidth,
                rect.right,
            ),
        ),
        height: Math.ceil(
            Math.max(
                document.documentElement.scrollHeight,
                document.body.scrollHeight,
                rect.bottom,
            ),
        ),
    };
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 2 };

// Opens a page that can load nothing from the network, loads the job's
// libraries and draws its input. Returns the page.
async function openPage(browser, deps, job) {
    const page = await browser.newPage();
    page.setDefaultTimeout(RENDER_TIMEOUT_MS);
    await page.setRequestInterception(true);
    page.on("request", (request) =>
        request.url() === "about:blank" ? request.continue() : request.abort(),
    );
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setViewport(job.viewport ?? DEFAULT_VIEWPORT);
    await page.setContent(
        job.csp
            ? PAGE.replace(
                  "<head>",
                  `<head><meta http-equiv="Content-Security-Policy" content="${job.csp}">`,
              )
            : PAGE,
    );
    for (const name of job.scripts) {
        await page.addScriptTag({ content: deps.libraries[name] });
    }
    for (const name of job.styles ?? []) {
        await page.addStyleTag({ content: deps.libraries[name] });
    }
    // The library's own message names the bad field or line.
    const inputError = await page.evaluate(job.draw, job.input);
    if (inputError) throw new ToolFailure(422, inputError);
    if (pageErrors.length) {
        throw new ToolFailure(422, `Visual page error: ${pageErrors[0]}`);
    }
    return page;
}

// Full-page capture in tiles that each stay under the attachment limit, as
// old Polli's studio did: a tile over the limit is halved, down to a
// readable minimum height.
async function captureTiles(page, viewport) {
    const content = await page.evaluate(measureContent);
    if (content.width > MAX_STUDIO_AXIS || content.height > MAX_STUDIO_AXIS) {
        throw new ToolFailure(
            422,
            `Visual content is ${content.width}x${content.height}; each axis is limited to ${MAX_STUDIO_AXIS}px.`,
        );
    }
    if (content.width * content.height > MAX_STUDIO_PIXELS) {
        throw new ToolFailure(
            422,
            `Visual content is ${content.width}x${content.height} (${content.width * content.height} pixels); limit is ${MAX_STUDIO_PIXELS} pixels.`,
        );
    }
    const pending = [{ y: 0, height: content.height }];
    const pngs = [];
    const images = [];
    while (pending.length) {
        if (pngs.length + pending.length > MAX_STUDIO_TILES) {
            throw new ToolFailure(
                422,
                `Visual requires more than ${MAX_STUDIO_TILES} images to stay below the ${MAX_STUDIO_TILE_BYTES / 1024 / 1024} MiB image limit. Make it shorter.`,
            );
        }
        const tile = pending.shift();
        const png = await page.screenshot({
            type: "png",
            captureBeyondViewport: true,
            clip: {
                x: 0,
                y: tile.y,
                width: content.width,
                height: tile.height,
            },
        });
        if (png.byteLength > MAX_STUDIO_TILE_BYTES) {
            if (tile.height < MIN_STUDIO_TILE_HEIGHT * 2) {
                throw new ToolFailure(
                    422,
                    `A visual tile exceeds ${MAX_STUDIO_TILE_BYTES / 1024 / 1024} MiB at minimum readable height. Simplify the visual.`,
                );
            }
            const top = Math.floor(tile.height / 2);
            pending.unshift(
                { y: tile.y, height: top },
                { y: tile.y + top, height: tile.height - top },
            );
            continue;
        }
        pngs.push(png);
        images.push({
            width: content.width,
            height: tile.height,
            y: tile.y,
            bytes: png.byteLength,
        });
    }
    return { pngs, extra: { capture: { viewport, content, images } } };
}

async function capture(browser, deps, job) {
    const page = await openPage(browser, deps, job);
    if (job.tiles) return captureTiles(page, job.viewport);
    // An element screenshot is not clipped to the viewport, so a wide facet
    // grid or a long table is measured before it is captured.
    const element = await page.$("#out");
    const { width, height } = await element.boundingBox();
    const scale = Math.min(
        1,
        MAX_IMAGE_SIDE / Math.max(width, height),
        Math.sqrt(MAX_IMAGE_AREA / (width * height)),
    );
    if (scale < MIN_IMAGE_SCALE) {
        throw new ToolFailure(
            422,
            `The image would be ${Math.ceil(width)}x${Math.ceil(height)} px, too large to scale down readably. Split it into several visuals, or use fewer facets, categories or rows.`,
        );
    }
    if (scale < 1) {
        const png = await page.screenshot({
            type: "png",
            captureBeyondViewport: true,
            clip: {
                x: 0,
                y: 0,
                width: Math.ceil(width),
                height: Math.ceil(height),
                scale,
            },
        });
        return { pngs: [png], extra: { scaledTo: Number(scale.toFixed(2)) } };
    }
    return { pngs: [await element.screenshot({ type: "png" })], extra: {} };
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

// Bills the time a browser was open when it produced the images, when the
// caller's own input could not be drawn (422) or when it ran past the
// deadline (504). A browser that never started,
// a crash, and an image storage could not keep cost the caller nothing. The
// receipt is written last, so it carries the call's real outcome. Every job
// (a table's pages) shares one browser launch.
async function render(env, deps, reportUsage, tool, jobs, extra = {}) {
    let browserMs = 0;
    let images;
    let failure;
    let captureExtra = {};
    try {
        const browser = await deps.launch(env).catch((error) => {
            throw new ToolFailure(
                503,
                `Renderer unavailable: ${error.message}`,
            );
        });
        const openedAt = Date.now();
        const pngs = [];
        try {
            for (const job of jobs) {
                // A stuck page cannot hold the browser: the deadline rejects and
                // the finally below closes it.
                let timer;
                const captured = await Promise.race([
                    capture(browser, deps, job),
                    new Promise((_, reject) => {
                        timer = setTimeout(
                            () =>
                                reject(
                                    new ToolFailure(
                                        504,
                                        `Render exceeded ${RENDER_TIMEOUT_MS / 1000} s. Simplify the input.`,
                                    ),
                                ),
                            RENDER_TIMEOUT_MS,
                        );
                    }),
                ]).finally(() => clearTimeout(timer));
                pngs.push(...captured.pngs);
                captureExtra = { ...captureExtra, ...captured.extra };
            }
        } finally {
            await browser.close().catch(() => undefined);
            browserMs = Date.now() - openedAt;
        }
        images = [];
        for (const png of pngs) images.push(await host(env, tool, png));
    } catch (error) {
        failure =
            error instanceof ToolFailure
                ? error
                : new ToolFailure(502, `Rendering failed: ${error.message}`);
    }

    const seconds =
        !failure || failure.status === 422 || failure.status === 504
            ? browserMs / 1000
            : 0;
    reportUsage({
        cost: seconds * VISUALS_BROWSER_PRICE_PER_SECOND,
        tool,
        status: failure?.status ?? 200,
        adjustmentId: ADJUSTMENT_ID,
        adjustmentUnits: seconds,
        error: failure?.message,
    });
    if (failure) throw failure;
    const urls = images.map(({ url }) => url);
    return {
        content: [
            ...urls.map((uri) => ({
                type: "resource_link",
                uri,
                name: tool,
                mimeType: "image/png",
            })),
            {
                type: "text",
                text: JSON.stringify({
                    url: urls[0],
                    urls,
                    ...extra,
                    ...captureExtra,
                }),
            },
        ],
    };
}

// Inline markup old Polli's table renderer understood: `code`, ***bold
// italic***, **bold**, *italic* and __underline__.
const INLINE =
    /(`[^`]+`|\*\*\*[^*]+?\*\*\*|\*\*[^*]+?\*\*|\*[^*]+?\*|__[^_]+?__)/;
export function parseInline(text) {
    return text
        .split(INLINE)
        .filter(Boolean)
        .map((part) => {
            if (/^`[^`]+`$/.test(part))
                return { text: part.slice(1, -1), code: true };
            if (/^\*\*\*[^*]+?\*\*\*$/.test(part))
                return { text: part.slice(3, -3), bold: true, italic: true };
            if (/^\*\*[^*]+?\*\*$/.test(part))
                return { text: part.slice(2, -2), bold: true };
            if (/^\*[^*]+?\*$/.test(part))
                return { text: part.slice(1, -1), italic: true };
            if (/^__[^_]+?__$/.test(part))
                return { text: part.slice(2, -2), underline: true };
            return { text: part };
        });
}

// Replaces links with "[n] (domain)", as old Polli did, since an image
// cannot be clicked. The numbered links are returned with the result.
const LINK = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)]+)/g;
function numberLinks(text, links) {
    return text.replace(LINK, (_match, _label, markdown, plain) => {
        const url = markdown ?? plain;
        if (!links.includes(url)) links.push(url);
        let domain = url;
        try {
            domain = new URL(url).host.replace(/^www\./, "");
        } catch {}
        return `[${links.indexOf(url) + 1}] (${domain})`;
    });
}

// Old Polli's source checks: strip a markdown fence, refuse browser
// capabilities the page must not use, require function Visual().
function cleanStudioSource(source) {
    let text = source.trim();
    if (text.startsWith("```")) {
        text = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "";
        text = text.trimEnd().replace(/```$/, "").trim();
    }
    if (STUDIO_FORBIDDEN.test(text)) {
        throw new ToolFailure(
            422,
            "Visual source contains a disallowed browser capability: no import, export, require, fetch, XMLHttpRequest, script, iframe, form or javascript: URLs.",
        );
    }
    if (!text.includes("function Visual")) {
        throw new ToolFailure(
            422,
            "Visual source must define function Visual().",
        );
    }
    return text;
}

const isHeatmap = (spec) =>
    (spec.mark?.type ?? spec.mark) === "rect" ||
    (spec.layer ?? []).some((l) => (l.mark?.type ?? l.mark) === "rect");

// Real specs past 100 points are refused and the error says how to aggregate;
// plain data is bucket-summed in coerce.js (as old Polli did).
export function chartSizeError(spec) {
    const rows = spec.data?.values?.length ?? 0;
    if (isHeatmap(spec)) {
        return rows > MAX_HEATMAP_CELLS
            ? `Heatmap has ${rows} cells; it is unreadable past ${MAX_HEATMAP_CELLS}. Summarize it to at most ${MAX_HEATMAP_CELLS} rows in data.values.`
            : undefined;
    }
    // A binned histogram is aggregated by Vega-Lite, so any row count draws.
    return rows > MAX_CHART_ROWS && !spec.encoding?.x?.bin
        ? `Chart has ${rows} rows in data.values; send at most ${MAX_CHART_ROWS} marks. Aggregate first (sum or average into buckets such as days or weeks) and send the buckets.`
        : undefined;
}

// Old Polli sized the Mermaid viewport from the source: wider for more nodes,
// taller for more lines, LR/RL flowcharts capped at 800.
export function diagramViewport(source) {
    const lines = source.split("\n").length;
    const nodes =
        Math.max(
            source.split("-->").length - 1,
            source.split("---").length - 1,
            source.split("participant").length - 1,
        ) + 1;
    const width = Math.min(1920, Math.max(1100, 900 + nodes * 35));
    let height = Math.min(1080, Math.max(800, 650 + lines * 12));
    if (/^\s*(flowchart|graph)\s+(LR|RL)\b/m.test(source)) {
        height = Math.min(height, 800);
    }
    return { width, height, deviceScaleFactor: 2 };
}

const BILLING = `Billed at $${VISUALS_BROWSER_PRICE_PER_SECOND.toFixed(8)} per second of browser time, usually 3 to 6 seconds.`;

function buildServer(env, deps, reportUsage) {
    const server = new McpServer(
        { name: "pollinations-visuals-mcp", version: "0.1.0" },
        {
            instructions:
                "Render charts, diagrams, tables, LaTeX math and React/Tailwind visuals as PNG images hosted on media.pollinations.ai, and show the returned link to the user. Use these tools instead of Markdown tables or Mermaid code blocks when the reply goes somewhere that does not render them, such as Discord. Data must be inline: the renderer has no network access.",
            capabilities: { tools: {} },
        },
    );
    server.registerTool(
        "renderChart",
        {
            description: `Render a Vega-Lite v6 chart as a PNG and return its hosted link. Any Vega-Lite mark works: bar, line, area, point, arc (pie and donut), rect (heatmap), boxplot, layered and faceted charts. Put the rows in data.values (at most ${MAX_CHART_ROWS}, or ${MAX_HEATMAP_CELLS} cells for a rect heatmap: aggregate excess detail first); data.url cannot load. Never use dual axes, rainbow scales or 3D; keep pie and donut charts to 8 slices or fewer. A dark theme applies unless spec.config overrides it. ${BILLING}`,
            inputSchema: z.object({
                spec: z.preprocess(
                    coerceChartSpec,
                    z
                        .looseObject(
                            {
                                data: z
                                    .looseObject({
                                        url: z
                                            .never({
                                                error: "data.url cannot load: the renderer has no network access. Put the rows in data.values.",
                                            })
                                            .optional(),
                                    })
                                    .optional(),
                            },
                            {
                                error: 'spec must be a Vega-Lite spec object, not a string or array: {"data":{"values":[{"x":"a","y":1}]},"mark":"bar","encoding":{"x":{"field":"x","type":"nominal"},"y":{"field":"y","type":"quantitative"}}}.',
                            },
                        )
                        .refine((spec) => !chartSizeError(spec), {
                            error: ({ input }) => chartSizeError(input),
                        })
                        .describe(
                            'Vega-Lite spec, e.g. {"title":"Requests","data":{"values":[{"model":"flux","n":120}]},"mark":"bar","encoding":{"x":{"field":"model","type":"nominal"},"y":{"field":"n","type":"quantitative"}}}. Plain data is also accepted and drawn as a bar chart: {"Text":60,"Image":40}, [{"label":"Text","value":60}], {"labels":[..],"data":[..]}, a markdown/CSV table or JSON string; add "type":"line"|"area"|"pie"|"donut"|"histogram" to change the mark and "options":{"caption":"..."} for a footnote.',
                        ),
                ),
            }),
        },
        ({ spec }) =>
            render(env, deps, reportUsage, "renderChart", [
                {
                    scripts: ["vega", "vegaLite"],
                    draw: drawChart,
                    input: { spec, config: VEGA_LITE_CONFIG },
                },
            ]),
    );
    server.registerTool(
        "renderDiagram",
        {
            description: `Render Mermaid source as a PNG and return its hosted link. Any Mermaid type works: flowchart, sequenceDiagram, classDiagram, stateDiagram, erDiagram, gantt, pie, mindmap, timeline, gitGraph. A syntax error is returned with the line it is on. ${BILLING}`,
            inputSchema: z.object({
                source: z
                    .string({
                        error: 'source must be Mermaid source as a plain string, e.g. "flowchart TD\\n  A --> B".',
                    })
                    .min(1)
                    .max(20_000)
                    .describe(
                        "Mermaid source without code fences, e.g. flowchart LR\\n  A --> B",
                    ),
            }),
        },
        ({ source }) =>
            render(env, deps, reportUsage, "renderDiagram", [
                {
                    scripts: ["mermaid"],
                    draw: drawDiagram,
                    input: { source, palette: DARK },
                    viewport: diagramViewport(source),
                },
            ]),
    );
    server.registerTool(
        "renderMath",
        {
            description: `Render LaTeX math as a PNG (white on dark) and return its hosted link. Give the bare formula: no $, $$, \\[ \\] delimiters and no code fences. Full environments such as \\begin{aligned}...\\end{aligned}, matrices and cases are accepted whole. A LaTeX error is returned with its position. ${BILLING}`,
            inputSchema: z.object({
                latex: z
                    .string()
                    .min(1)
                    .max(MAX_LATEX_CHARS)
                    .refine(
                        (latex) =>
                            !/^\s*(\$|\\\[|```)|(\$|\\\]|```)\s*$/.test(latex),
                        "Remove the $, $$, \\[ \\] or code-fence delimiters: send only the formula.",
                    )
                    .describe(
                        "LaTeX source, e.g. \\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
                    ),
                displayMode: z
                    .boolean()
                    .default(true)
                    .describe(
                        "true for a block (display) formula, false for inline style.",
                    ),
            }),
        },
        ({ latex, displayMode }) =>
            render(env, deps, reportUsage, "renderMath", [
                {
                    scripts: ["katex"],
                    styles: ["katexCss"],
                    draw: drawMath,
                    input: { latex, displayMode },
                },
            ]),
    );
    server.registerTool(
        "renderTable",
        {
            description: `Render a table as PNG images and return their hosted links. Cells accept inline markup: \`code\`, **bold**, *italic*, ***bold italic*** and __underline__; links become numbered "[1] (domain)" references listed in the result. Set align per column. Also accepts a list of objects, a list of lists with a header row, {columns,data}, or a markdown/CSV/JSON string in data; numbers become text. Up to ${MAX_TABLE_COLUMNS} columns and ${TABLE_ROWS_PER_PAGE * MAX_TABLE_PAGES} rows; every ${TABLE_ROWS_PER_PAGE} rows make one image (page), returned in order in urls. ${BILLING}`,
            inputSchema: z.preprocess(
                coerceTableInput,
                z
                    .object({
                        title: z.string().max(200).optional(),
                        headers: z
                            .array(z.string().max(1000), {
                                error: 'headers must be an array of strings, with rows an array of string arrays: {"headers":["a","b"],"rows":[["1","2"]]}.',
                            })
                            .min(1)
                            .max(MAX_TABLE_COLUMNS),
                        rows: z
                            .array(z.array(z.string().max(1000)), {
                                error: 'rows must be an array of string arrays, one per row: {"headers":["a","b"],"rows":[["1","2"]]}. ',
                            })
                            .min(1)
                            .max(TABLE_ROWS_PER_PAGE * MAX_TABLE_PAGES),
                        align: z
                            .array(z.enum(["left", "center", "right"]))
                            .max(MAX_TABLE_COLUMNS)
                            .optional()
                            .describe(
                                'One entry per column, e.g. ["left","right"]. Missing entries are left.',
                            ),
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
            ),
        },
        ({ title, headers, rows, align = [] }) => {
            const links = [];
            const cell = (text) => parseInline(numberLinks(text, links));
            const pages = [];
            for (let i = 0; i < rows.length; i += TABLE_ROWS_PER_PAGE) {
                pages.push(rows.slice(i, i + TABLE_ROWS_PER_PAGE));
            }
            const jobs = pages.map((page, index) => ({
                scripts: [],
                draw: drawTable,
                input: {
                    title:
                        pages.length === 1
                            ? title
                            : [title, `${index + 1}/${pages.length}`]
                                  .filter(Boolean)
                                  .join(" · "),
                    headers: headers.map(cell),
                    rows: page.map((row) => row.map(cell)),
                    aligns: align,
                },
            }));
            return render(
                env,
                deps,
                reportUsage,
                "renderTable",
                jobs,
                links.length ? { links } : {},
            );
        },
    );
    server.registerTool(
        "renderStudio",
        {
            description: `Render a model-written React component with Tailwind classes as full-page PNG images and return their hosted links. Define function Visual() that returns the JSX; use only literal Tailwind utility classes (no dynamic class names) and lucide icons from the Icons object (Icons.Activity). React is in scope; there are no imports, hooks that fetch, network requests or external images. Long pages are cut into tiles (urls, in order). ${BILLING}`,
            inputSchema: z.object({
                source: z
                    .string()
                    .min(1)
                    .max(MAX_STUDIO_SOURCE)
                    .describe(
                        "JSX source without code fences that defines function Visual().",
                    ),
                width: z
                    .number()
                    .int()
                    .min(320)
                    .max(3840)
                    .default(1440)
                    .describe("Viewport width in CSS pixels."),
                height: z
                    .number()
                    .int()
                    .min(240)
                    .max(2160)
                    .default(900)
                    .describe(
                        "Viewport height in CSS pixels; the capture is the full page.",
                    ),
            }),
        },
        ({ source, width, height }) => {
            const cleaned = cleanStudioSource(source);
            const viewport = { width, height, deviceScaleFactor: 1 };
            return render(env, deps, reportUsage, "renderStudio", [
                {
                    scripts: [
                        "react",
                        "reactDom",
                        "babel",
                        "lucide",
                        "tailwind",
                    ],
                    draw: drawStudio,
                    input: { source: cleaned },
                    viewport,
                    csp: STUDIO_CSP,
                    tiles: true,
                },
            ]);
        },
    );
    return server;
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
                { onerror: (error) => console.error(error) },
            );
            const response = await handler.fetch(request, requestBody);
            // Read the body first: the tool may finish while it streams, and
            // its usage must be on the headers.
            const body = await response.arrayBuffer();
            return withMcpUsageHeaders(new Response(body, response), usage);
        },
    };
}
