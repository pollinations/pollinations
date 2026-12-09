/**
 * Server-rendered model pages (/models, /models/<id>) and the sitemap.
 *
 * The site does not redeploy when the model registry changes, so the pages
 * read gen's public catalog at request time, cached for an hour. Only official
 * models get pages; community models and agents stay on enter's model list.
 */

import { hasFreePricing } from "../../shared/model-price-display";
import {
    formatAdjustmentPrice,
    formatPriceLine,
    modelPriceLines,
} from "../../shared/model-price-lines";
import type { ModelInfo } from "../../shared/registry/model-info";
import { playgroundModelOverride } from "./data/playground-model-overrides";
import { ROUTE_META } from "./routeMeta";

const SITE = "https://pollinations.ai";
const GEN = "https://gen.pollinations.ai";
const CATALOG_URL = `${GEN}/models?source=official`;
const CACHE_SECONDS = 3600;
const CATALOG_TIMEOUT_MS = 10_000;

type Model = Pick<
    ModelInfo,
    | "name"
    | "title"
    | "description"
    | "category"
    | "publisher"
    | "community"
    | "agent"
    | "paid_only"
    | "flat_rate"
    | "capabilities"
    | "context_length"
    | "pricing"
    | "pricing_units"
    | "pricing_variants"
    | "pricing_adjustments"
    | "pricing_default_label"
    | "video_capabilities"
> & {
    input_modalities: string[];
    output_modalities: string[];
    supported_endpoints: string[];
};

const CATEGORIES: Record<string, { label: string; guide?: string }> = {
    text: { label: "Text", guide: "text-generation" },
    image: { label: "Image", guide: "image-generation" },
    video: { label: "Video", guide: "video-generation" },
    audio: { label: "Audio", guide: "audio-generation" },
    "3d": { label: "3D", guide: "3d-generation" },
    embedding: { label: "Embeddings", guide: "embeddings" },
    realtime: { label: "Realtime" },
    decision: { label: "Decision" },
};

async function loadModels(): Promise<Model[]> {
    const response = await fetch(CATALOG_URL, {
        cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    } as RequestInit);
    if (!response.ok) throw new Error(`catalog ${response.status}`);
    const models = (await response.json()) as Model[];
    return models.filter((m) => !m.community && !m.agent);
}

const escapeHtml = (text: string) =>
    text.replace(
        /[&<>"']/g,
        (c) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[c] as string,
    );

// IDs contain "/", so encode each segment and keep the slashes.
const modelPath = (m: Model) =>
    `/models/${m.name.split("/").map(encodeURIComponent).join("/")}`;
const modelUrl = (m: Model) => `${SITE}${modelPath(m)}`;

// --- Prices -----------------------------------------------------------------

// Enter's model list formatting, so both show the same price for a model.
export function priceRows(m: Model): [string, string][] {
    const rates = modelPriceLines(m, m.category).map((line) => {
        const { label, value } = formatPriceLine(line);
        return [label, line.unit === "token" ? `${value} tokens` : value] as [
            string,
            string,
        ];
    });
    // Usage-based prices; option-specific ones show their default option.
    const adjustments = (m.pricing_adjustments ?? [])
        .filter(({ option }) => !option || option.default)
        .map((adjustment) => {
            const { value, unit } = formatAdjustmentPrice(adjustment);
            const suffix = adjustment.suffix ? ` · ${adjustment.suffix}` : "";
            return [
                escapeHtml(adjustment.label),
                escapeHtml(`${value}${unit}${suffix}`),
            ] as [string, string];
        });
    return [...rates, ...adjustments];
}

// --- Code examples ----------------------------------------------------------

const AUTH = '-H "Authorization: Bearer $POLLINATIONS_API_KEY"';
const getMedia = (path: string, id: string, file: string) =>
    `curl "${GEN}${path}?model=${id}" \\\n  ${AUTH} \\\n  -o ${file}`;
const postJson = (path: string, body: object, file?: string) =>
    `curl ${GEN}${path} \\\n  ${AUTH} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body)}'${file ? ` \\\n  -o ${file}` : ""}`;

// First supported endpoint wins, so video models (which also list the image
// endpoint) get the video example.
// Play records the models whose images aren't JPEGs (GIF, SVG, PNG).
function imageFile(m: Model): string {
    const formats = playgroundModelOverride(m.name)?.imageFormats ?? {};
    const format = Object.entries(formats).find(
        ([, { mode }]) => mode === "native" || mode === "default",
    )?.[0];
    return `image.${!format || format === "jpeg" ? "jpg" : format}`;
}

const EXAMPLES: [string, (m: Model) => string][] = [
    [
        "/video/{prompt}",
        (m) =>
            getMedia(
                "/video/a%20fox%20running%20in%20snow",
                m.name,
                "video.mp4",
            ),
    ],
    [
        "/3d/{prompt}",
        (m) => getMedia("/3d/a%20wooden%20chair", m.name, "model.glb"),
    ],
    [
        "/image/{prompt}",
        (m) =>
            getMedia("/image/a%20lighthouse%20at%20dawn", m.name, imageFile(m)),
    ],
    [
        "/audio/{text}",
        (m) =>
            getMedia("/audio/Hello%20from%20Pollinations", m.name, "audio.mp3"),
    ],
    [
        "/v1/audio/speech",
        (m) =>
            postJson(
                "/v1/audio/speech",
                { model: m.name, input: "Hello from Pollinations" },
                "speech.mp3",
            ),
    ],
    [
        "/v1/audio/transcriptions",
        (m) =>
            `curl ${GEN}/v1/audio/transcriptions \\\n  ${AUTH} \\\n  -F file=@audio.mp3 \\\n  -F model=${m.name}`,
    ],
    [
        "/v1/embeddings",
        (m) =>
            postJson("/v1/embeddings", { model: m.name, input: "Hello world" }),
    ],
    [
        "/v1/chat/completions",
        (m) =>
            postJson("/v1/chat/completions", {
                model: m.name,
                messages: [{ role: "user", content: "Hello!" }],
            }),
    ],
];

// Models that gen rejects without a media input (an image to edit, a video to
// add sound to, a photo and voice to animate). A prompt-only example would
// fail, and a placeholder URL would too, so they get no example.
const NEEDS_MEDIA = new Set([
    "heygen/heygen-avatar-6",
    "heygen/heygen-avatar-6-turbo",
    "prunaai/p-image-edit",
    "sonilo/sonilo-1.1-sfx",
]);

function needsMedia(m: Model): boolean {
    if (NEEDS_MEDIA.has(m.name)) return true;
    // Transcription examples upload a file; every other example sends text.
    if (m.supported_endpoints.includes("/v1/audio/transcriptions"))
        return false;
    if (!m.input_modalities.includes("text")) return true;
    // Video-to-video models (upscale, replace, sound effects) need a source.
    const video = m.video_capabilities ?? [];
    return video.includes("reference_videos") && !video.includes("start_frame");
}

export function codeExample(m: Model): string | undefined {
    if (needsMedia(m)) return undefined;
    return EXAMPLES.find(([endpoint]) =>
        m.supported_endpoints.includes(endpoint),
    )?.[1](m);
}

// --- HTML -------------------------------------------------------------------

const STYLE = `
:root{--bg:#fffdf7;--fg:#1d1b16;--muted:#6b665c;--line:#e6e1d4;--code:#f3efe3;--link:#8a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#14130f;--fg:#f1ede2;--muted:#a39d8f;--line:#2e2b24;--code:#1f1d18;--link:#f2b84b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}a{color:var(--link)}
header{display:flex;gap:16px;align-items:center;font-size:14px;margin-bottom:32px}header a{text-decoration:none}
h1{font-size:2rem;line-height:1.2;margin:0 0 8px}h2{font-size:1.2rem;margin:32px 0 12px}
.muted{color:var(--muted)}code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--code);padding:16px;border-radius:8px;overflow-x:auto;white-space:pre}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:8px 0;border-bottom:1px solid var(--line);vertical-align:top}th{font-weight:500;color:var(--muted);width:40%}
ul.models{list-style:none;padding:0;margin:0}ul.models li{padding:10px 0;border-bottom:1px solid var(--line)}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:24px}.actions a{border:1px solid var(--line);border-radius:999px;padding:6px 14px;text-decoration:none}`;

function page(opts: {
    title: string;
    description: string;
    canonical?: string;
    jsonLd?: object;
    body: string;
}): string {
    const { title, description, canonical, jsonLd, body } = opts;
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
${canonical ? `<link rel="canonical" href="${canonical}">\n<meta property="og:url" content="${canonical}">` : '<meta name="robots" content="noindex">'}
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<link rel="icon" href="/favicon.ico">
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
<style>${STYLE}</style>
</head>
<body><main>
<header><a href="/"><strong>pollinations.ai</strong></a><a href="/models">Models</a><a href="/play">Play</a><a href="${GEN}/docs">Docs</a></header>
${body}
</main></body>
</html>`;
}

const shortText = (text: string, max = 160) =>
    text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

function modelPage(m: Model): string {
    const category = CATEGORIES[m.category] ?? { label: m.category };
    const description =
        m.description ??
        `${m.title} by ${m.publisher} on the Pollinations API.`;
    const facts: [string, string][] = [
        ["Model ID", `<code>${escapeHtml(m.name)}</code>`],
        ["Publisher", escapeHtml(m.publisher)],
        ["Category", category.label],
        ["Input", escapeHtml(m.input_modalities.join(", "))],
        ["Output", escapeHtml(m.output_modalities.join(", "))],
        ...(m.context_length
            ? [
                  [
                      "Context window",
                      `${m.context_length.toLocaleString("en")} tokens`,
                  ] as [string, string],
              ]
            : []),
        ...(m.capabilities.length
            ? [
                  [
                      "Capabilities",
                      escapeHtml(m.capabilities.join(", ").replace(/_/g, " ")),
                  ] as [string, string],
              ]
            : []),
        ...(m.paid_only
            ? [["Balance", "Paid balance only"] as [string, string]]
            : []),
    ];
    const prices = priceRows(m);
    const example = codeExample(m);
    const tryable = !["3d", "embedding", "realtime"].includes(m.category);
    const rows = (list: [string, string][]) =>
        `<table>${list.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join("")}</table>`;

    return page({
        title: `${m.title} API – Pollinations.ai`,
        description: shortText(
            `${m.title} API by ${m.publisher}. ${description}`,
        ),
        canonical: modelUrl(m),
        jsonLd: {
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: m.title,
            applicationCategory: "DeveloperApplication",
            description,
            url: modelUrl(m),
            author: { "@type": "Organization", name: m.publisher },
        },
        body: `<p class="muted"><a href="/models">Models</a> / ${category.label}</p>
<h1>${escapeHtml(m.title)} API</h1>
<p>${escapeHtml(description)}</p>
${rows(facts)}
<h2>Pricing</h2>
${prices.length ? rows(prices) : hasFreePricing(m) ? "<p>Free to use.</p>" : '<p>See current prices on the <a href="https://enter.pollinations.ai/models">full model list</a>.</p>'}
${m.pricing_default_label ? `<p class="muted">Prices shown for ${escapeHtml(m.pricing_default_label)}. Other options are priced on the <a href="https://enter.pollinations.ai/models">full model list</a>.</p>` : ""}
<p class="muted">Billed in US dollars from your Pollinations balance. Get an API key at <a href="https://enter.pollinations.ai/keys">enter.pollinations.ai</a>.</p>
${example ? `<h2>Example</h2>\n<pre><code>${escapeHtml(example)}</code></pre>` : ""}
<div class="actions">
${tryable ? `<a href="/play?model=${encodeURIComponent(m.name)}">Try in Play</a>` : ""}
<a href="${GEN}/docs${category.guide ? `/${category.guide}` : ""}">${category.label} API guide</a>
<a href="${GEN}/docs">API reference</a>
</div>`,
    });
}

function indexPage(models: Model[]): string {
    const sections = Object.entries(CATEGORIES)
        .map(([key, { label }]) => {
            const list = models.filter((m) => m.category === key);
            if (!list.length) return "";
            return `<h2 id="${key}">${label} models</h2>
<ul class="models">${list
                .map(
                    (m) =>
                        `<li><a href="${modelPath(m)}"><strong>${escapeHtml(m.title)}</strong></a> <span class="muted">${escapeHtml(m.publisher)} · <code>${escapeHtml(m.name)}</code></span>${m.description ? `<br>${escapeHtml(m.description)}` : ""}</li>`,
                )
                .join("")}</ul>`;
        })
        .join("\n");
    return page({
        title: "AI Model APIs: Text, Image, Video and Audio – Pollinations.ai",
        description: `Browse ${models.length} AI models for text, image, video and audio generation, with prices and code examples. One API key for all of them.`,
        canonical: `${SITE}/models`,
        body: `<h1>AI models</h1>
<p>Every model below works through one API at <code>gen.pollinations.ai</code> with one key. Prices are in US dollars.</p>
${sections}`,
    });
}

const NOT_FOUND = page({
    title: "Model not found – Pollinations.ai",
    description: "This model does not exist or is no longer available.",
    body: `<h1>Model not found</h1>
<p>This model does not exist or is no longer available. See <a href="/models">all models</a>.</p>`,
});

function sitemap(models: Model[]): string {
    const paths = [
        ...Object.keys(ROUTE_META),
        "/models",
        ...models.map(modelPath),
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((p) => `  <url><loc>${SITE}${p === "/" ? "/" : escapeHtml(p)}</loc></url>`).join("\n")}
</urlset>
`;
}

function respond(
    request: Request,
    body: string,
    status = 200,
    type = "text/html; charset=utf-8",
): Response {
    return new Response(request.method === "HEAD" ? null : body, {
        status,
        headers: {
            "Content-Type": type,
            "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
        },
    });
}

/** Handles /models, /models/<id> and /sitemap.xml; undefined for other paths. */
export async function modelPagesResponse(
    request: Request,
    pathname: string,
): Promise<Response | undefined> {
    const path =
        pathname.length > 1 && pathname.endsWith("/")
            ? pathname.slice(0, -1)
            : pathname;
    const isSitemap = path === "/sitemap.xml";
    if (!isSitemap && path !== "/models" && !path.startsWith("/models/")) {
        return undefined;
    }

    let models: Model[];
    try {
        models = await loadModels();
    } catch {
        // Uncached, so neither a page nor a sitemap missing the models sticks.
        return new Response("Model catalog unavailable", {
            status: 503,
            headers: { "Retry-After": "60", "Cache-Control": "no-store" },
        });
    }
    if (isSitemap) {
        return respond(request, sitemap(models), 200, "application/xml");
    }
    if (path === "/models") return respond(request, indexPage(models));
    // Accept raw and percent-encoded IDs (e.g. ":" or "%3A"); the page's
    // canonical tag names the encoded form.
    let id: string;
    try {
        id = path
            .slice("/models/".length)
            .split("/")
            .map(decodeURIComponent)
            .join("/");
    } catch {
        return respond(request, NOT_FOUND, 404);
    }
    const model = models.find((m) => m.name === id);
    return model
        ? respond(request, modelPage(model))
        : respond(request, NOT_FOUND, 404);
}
