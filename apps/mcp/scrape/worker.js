import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { VISUALS_BROWSER_PRICE_PER_SECOND } from "../../../shared/registry/mcp.ts";
import { readResponseBytes } from "../../../shared/response-bytes.ts";
import {
    bm25Filter,
    cssExtract,
    fileTypeFromUrl,
    htmlToMarkdown,
    isBotBlocked,
    looksLikeLoginWall,
    pageMetadata,
    pageParts,
    pageTitle,
    parseFile,
    prunedMarkdown,
    REGEX_PRESETS,
    rankBySimilarity,
    regexExtract,
    semanticChunks,
} from "./extract.js";

const ADJUSTMENT_ID = "scrape.browser_run.v1";
const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Old limits: the LLM sees at most 24,000 characters of a page; `multi` takes
// 10 URLs, 5 at a time, and bounds each item and the whole response.
const MAX_LLM_CHARS = 24_000;
const MAX_MULTI_URLS = 10;
const MULTI_CONCURRENCY = 5;
const MULTI_ITEM_CHARS = 12_000;
const MULTI_RESPONSE_CHARS = 48_000;
// New: the old tool returned whole pages and left trimming to the bot.
const MAX_OUTPUT_CHARS = 60_000;
const COMPLEXITY_MODELS = {
    low: "openai/gpt-6-luna",
    mid: "openai/gpt-6-sol",
    high: "openai/gpt-6-sol",
};
const EMBEDDING_MODEL = "openai/text-embedding-3-small";
// Rendered screenshots and PDFs travel as base64 in the JSON result; above
// this many bytes the artifact is dropped and marked omitted.
const MAX_ARTIFACT_BYTES = 3 * 1024 * 1024;
const BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
const X_HOSTS = new Set([
    "x.com",
    "www.x.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
]);

class ToolFailure extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const json = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
});

const cap = (text, limit = MAX_OUTPUT_CHARS) =>
    text.length > limit
        ? { text: text.slice(0, limit), truncated: true }
        : { text };

function parseHttpUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new ToolFailure(422, "Invalid URL format");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ToolFailure(
            422,
            "Invalid URL - must include http:// or https://",
        );
    }
    return url;
}

// One browser per tool call, started on first need and shared by every page
// the call opens, so a `multi` of ten URLs bills one launch.
function createSession(env, deps) {
    let launching;
    let openedAt = 0;
    let browserMs = 0;
    return {
        async newPage() {
            launching ??= deps.launch(env).then(
                (browser) => {
                    openedAt = Date.now();
                    return browser;
                },
                (error) => {
                    throw new ToolFailure(
                        503,
                        `Renderer unavailable: ${error.message}`,
                    );
                },
            );
            return (await launching).newPage();
        },
        async close() {
            if (!openedAt) return;
            const browser = await launching;
            await browser.close().catch(() => undefined);
            browserMs = Date.now() - openedAt;
        },
        seconds: () => browserMs / 1000,
    };
}

// --- fetchers ---------------------------------------------------------------

const TEXT_TYPE =
    /^(text\/|application\/(json|javascript|x-ndjson|xml|xhtml\+xml)|image\/svg\+xml)|[+]xml$|[+]json$/;

// Decodes a body in the charset the server or the page declares. A binary
// content type (PDF, image, archive) is refused: decoded as text it would come
// back as garbage "success".
export async function readText(response, maxBytes, tooLarge) {
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    const mime = type.split(";")[0].trim();
    if (mime && !TEXT_TYPE.test(mime) && mime !== "application/octet-stream") {
        await response.body?.cancel().catch(() => {});
        throw new ToolFailure(
            415,
            `The URL serves ${mime}, which is binary and cannot be read as text.`,
        );
    }
    const bytes = await readResponseBytes(response, maxBytes, tooLarge);
    if (bytes.subarray(0, 8192).includes(0)) {
        throw new ToolFailure(
            415,
            `The URL serves binary data${mime ? ` (${mime})` : ""} that cannot be read as text.`,
        );
    }
    const declared =
        type.match(/charset=["']?([\w-]+)/)?.[1] ??
        new TextDecoder("latin1")
            .decode(bytes.subarray(0, 1024))
            .match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
    let decoder;
    try {
        decoder = new TextDecoder(declared ?? "utf-8");
    } catch {
        decoder = new TextDecoder();
    }
    return decoder.decode(bytes);
}

// The old scraper impersonated Chrome's TLS fingerprint (rnet, curl_cffi).
// Workers cannot: the runtime owns the TLS handshake, so sites that block on
// the fingerprint cannot be passed here. The closest equal replacement is two
// complete, browser-consistent header profiles (Chrome, then Firefox), with
// Jina Reader and a real browser as the next fallbacks in getPage.
const HEADER_PROFILES = [
    {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Ch-Ua":
            '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
        "Sec-Ch-Ua-Mobile": "?0",
        "Sec-Ch-Ua-Platform": '"Windows"',
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1",
    },
    {
        "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:138.0) Gecko/20100101 Firefox/138.0",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Upgrade-Insecure-Requests": "1",
    },
];

async function fetchHtml(url, timeoutMs, headers) {
    const response = await fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
    });
    const html = await readText(
        response,
        MAX_HTML_BYTES,
        () => new Error("Page is larger than 5 MiB."),
    );
    return { status: response.status, html };
}

function formatXContent(payload) {
    const tweet = payload.tweet;
    if (tweet) {
        const author = tweet.author ?? {};
        const handle = author.screen_name ?? "unknown";
        const lines = [
            `# Post by ${author.name ?? handle} (@${handle})`,
            "",
            tweet.text ?? "",
            "",
            `- Posted: ${tweet.created_at ?? "unknown"}`,
            `- Likes: ${(tweet.likes ?? 0).toLocaleString("en")} | Reposts: ${(tweet.retweets ?? 0).toLocaleString("en")} | Replies: ${(tweet.replies ?? 0).toLocaleString("en")}`,
            `- URL: ${tweet.url ?? ""}`,
        ];
        if (tweet.replying_to)
            lines.push(`- Replying to: @${tweet.replying_to}`);
        for (const item of tweet.media?.all ?? []) {
            if (item.url)
                lines.push(`- Media (${item.type ?? "media"}): ${item.url}`);
        }
        if (tweet.community_note) {
            lines.push(
                "",
                "**Community note:**",
                String(tweet.community_note).slice(0, 1500),
            );
        }
        return { title: `Post by @${handle}`, markdown: lines.join("\n") };
    }
    const user = payload.user;
    if (user) {
        const handle = user.screen_name ?? "unknown";
        return {
            title: `@${handle}`,
            markdown: [
                `# @${handle} — ${user.name ?? ""}`.trimEnd(),
                "",
                user.description ?? "",
                "",
                `- Followers: ${(user.followers ?? 0).toLocaleString("en")} | Following: ${(user.following ?? 0).toLocaleString("en")}`,
                `- Posts: ${(user.tweets ?? 0).toLocaleString("en")}`,
                `- URL: ${user.url ?? ""}`,
            ].join("\n"),
        };
    }
    return undefined;
}

// x.com answers a login wall to anything without a session. fxtwitter's public
// API returns the post itself, so it goes ahead of the generic fetchers.
async function tryX(url, timeoutMs) {
    if (!X_HOSTS.has(url.host.toLowerCase())) return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    if (!path) return undefined;
    try {
        const response = await fetch(`https://api.fxtwitter.com${path}`, {
            headers: { "User-Agent": "polli-bot/1.0" },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) return undefined;
        const payload = await response.json();
        if (payload.code !== 200) return undefined;
        const formatted = formatXContent(payload);
        return formatted && { ...formatted, fetcher: "fxtwitter" };
    } catch {
        return undefined;
    }
}

// Last resort for markdown: Jina Reader fetches from its own network, useful
// when the target blocks this one. It cannot beat a block that covers Jina.
async function tryJina(url, timeoutMs) {
    try {
        const response = await fetch(`https://r.jina.ai/${url.href}`, {
            headers: {
                "User-Agent": "polli-bot/1.0",
                "X-Return-Format": "markdown",
            },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) return undefined;
        const text = await response.text();
        return text && !looksLikeLoginWall(text)
            ? { title: "", markdown: text, fetcher: "jina" }
            : undefined;
    } catch {
        return undefined;
    }
}

// Runs inside the page. Removes fixed or sticky cookie, consent and modal
// layers and restores scrolling that they locked.
const REMOVE_OVERLAYS = () => {
    const layers =
        '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[class*="modal" i],[class*="popup" i],[class*="overlay" i],[role="dialog"],[aria-modal="true"]';
    for (const el of document.querySelectorAll(layers)) {
        const { position } = getComputedStyle(el);
        if (position === "fixed" || position === "sticky") el.remove();
    }
    document.documentElement.style.overflow = "";
    document.body.style.overflow = "";
};

// Runs inside the page. Scrolls until the height stops growing (at most 30
// steps) so lazy-loaded content renders.
const SCROLL_FULL_PAGE = async () => {
    let last = -1;
    for (let i = 0; i < 30 && document.body.scrollHeight !== last; i++) {
        last = document.body.scrollHeight;
        window.scrollTo(0, last);
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    window.scrollTo(0, 0);
};

const artifact = (bytes) =>
    bytes.byteLength > MAX_ARTIFACT_BYTES
        ? { omitted: `larger than ${MAX_ARTIFACT_BYTES} bytes` }
        : { base64: Buffer.from(bytes).toString("base64") };

async function browserPage(
    ctx,
    url,
    {
        waitFor,
        jsCode,
        scrollFullPage,
        processIframes,
        removeOverlays = true,
        screenshot,
        pdf,
    },
) {
    const page = await ctx.session.newPage();
    try {
        await page.setUserAgent(BROWSER_UA);
        await page.goto(url.href, {
            waitUntil: "load",
            timeout: ctx.timeoutMs,
        });
        if (waitFor) {
            await page.waitForSelector(waitFor, { timeout: ctx.timeoutMs });
        }
        // A caller script (or a wedged page) cannot hold the browser session
        // past the tool's own budget: page.evaluate, page.content, iframe
        // reads and the screenshot/pdf artifacts have no per-call timeout,
        // so the CDP protocol default (~180 s) would be the only bound. The
        // deadline rejects with a 504, the finally below closes the page,
        // and the run wrapper bills the seconds actually held.
        let timer;
        const result = await Promise.race([
            (async () => {
                if (removeOverlays) await page.evaluate(REMOVE_OVERLAYS);
                if (scrollFullPage) await page.evaluate(SCROLL_FULL_PAGE);
                if (jsCode) await page.evaluate(jsCode);
                let html = await page.content();
                if (processIframes) {
                    for (const frame of page.frames()) {
                        if (frame === page.mainFrame()) continue;
                        const src = frame.url();
                        if (!src.startsWith("http")) continue;
                        try {
                            const inner = await frame.content();
                            const body =
                                inner.match(
                                    /<body[^>]*>([\s\S]*)<\/body>/i,
                                )?.[1] ?? inner;
                            html += `<section data-iframe="${src.replaceAll('"', "&quot;")}">${body}</section>`;
                        } catch {
                            // A frame that detached or blocks reads is skipped.
                        }
                    }
                }
                const result = { html, fetcher: "browser" };
                if (screenshot) {
                    result.screenshot = artifact(
                        await page.screenshot({
                            fullPage: true,
                            type: "png",
                        }),
                    );
                }
                if (pdf) {
                    result.pdf = artifact(
                        await page.pdf({ printBackground: true }),
                    );
                }
                return result;
            })(),
            new Promise((_, reject) => {
                timer = setTimeout(
                    () =>
                        reject(
                            new ToolFailure(
                                504,
                                `Timeout after ${ctx.timeoutMs / 1000}s - the page script, frames or artifacts never finished`,
                            ),
                        ),
                    ctx.timeoutMs,
                );
            }),
        ]).finally(() => clearTimeout(timer));
        return result;
    } catch (error) {
        if (error instanceof ToolFailure) throw error;
        if (/timeout/i.test(error.message)) {
            throw new ToolFailure(
                504,
                `Timeout after ${ctx.timeoutMs / 1000}s - page took too long to load`,
            );
        }
        throw new ToolFailure(502, `Failed to fetch page: ${error.message}`);
    } finally {
        await page.close().catch(() => undefined);
    }
}

// Returns { html?, markdown, title, fetcher }. Order: fxtwitter for x.com
// (always, whatever else is asked), plain fetches with browser-like headers
// (skipped when the caller needs the page rendered), Jina for markdown, then
// the browser. A blocked page or a login wall is a failure, never content.
async function getPage(ctx, urlText, options = {}) {
    const url = parseHttpUrl(urlText);
    const x = await tryX(url, Math.min(ctx.timeoutMs, 15_000));
    if (x) return x;
    const needBrowser =
        options.render === "browser" ||
        options.waitFor ||
        options.jsCode ||
        options.scrollFullPage ||
        options.processIframes ||
        options.screenshot ||
        options.pdf;
    if (!needBrowser) {
        for (const headers of HEADER_PROFILES) {
            try {
                const { status, html } = await fetchHtml(
                    url.href,
                    Math.min(ctx.timeoutMs, 18_000),
                    headers,
                );
                if (html && !isBotBlocked(html, status)) {
                    const markdown = htmlToMarkdown(html, {
                        images: options.images,
                    });
                    if (markdown.length > 50 && !looksLikeLoginWall(markdown)) {
                        return {
                            html,
                            markdown,
                            title: pageTitle(html),
                            fetcher: "fetch",
                        };
                    }
                }
            } catch (error) {
                if (error.status === 415) throw error;
                // Try the next header profile, then the next fetcher.
            }
        }
        if (!options.htmlNeeded) {
            const jina = await tryJina(url, Math.min(ctx.timeoutMs, 25_000));
            if (jina) return jina;
        }
    }
    const rendered = await browserPage(ctx, url, options);
    const markdown = htmlToMarkdown(rendered.html, {
        images: options.images,
    });
    if (isBotBlocked(rendered.html, 200) || looksLikeLoginWall(markdown)) {
        throw new ToolFailure(
            403,
            "Page requires a login or blocked automated access; no content available.",
        );
    }
    return { ...rendered, markdown, title: pageTitle(rendered.html) };
}

// --- Pollinations gateway (the caller's own key pays) -----------------------

async function gen(ctx, path, body) {
    if (!ctx.authorization) {
        throw new ToolFailure(
            401,
            "This tool needs a Pollinations API key to run the model.",
        );
    }
    const response = await fetch(`${ctx.baseUrl}${path}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: ctx.authorization,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new ToolFailure(
            response.status >= 500 ? 502 : response.status,
            `Pollinations returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
        );
    }
    return response.json();
}

async function complete(ctx, { system, user, complexity, temperature }) {
    const result = await gen(ctx, "/v1/chat/completions", {
        model: COMPLEXITY_MODELS[complexity],
        temperature,
        messages: [
            { role: "system", content: system },
            { role: "user", content: user },
        ],
    });
    const text = result.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
        throw new ToolFailure(502, "Extraction returned no output.");
    }
    return text;
}

async function llmExtract(ctx, markdown, { instruction, schema, complexity }) {
    const schemaPrompt = schema
        ? `\nReturn JSON conforming to this schema: ${JSON.stringify(schema)}`
        : "\nReturn valid JSON only.";
    const text = await complete(ctx, {
        system: "You extract requested facts from supplied web content. Do not invent facts. Return only valid JSON.",
        user: `Instruction: ${instruction}${schemaPrompt}\n\nContent (limited to ${MAX_LLM_CHARS} characters):\n${markdown.slice(0, MAX_LLM_CHARS)}`,
        complexity,
        temperature: 0,
    });
    let parsed;
    try {
        parsed = JSON.parse(
            text
                .trim()
                .replace(/^```(?:json)?\s*/i, "")
                .replace(/\s*```$/, ""),
        );
    } catch {
        throw new ToolFailure(502, "Extraction returned invalid JSON.");
    }
    const failed = Array.isArray(parsed)
        ? parsed.find((item) => item?.error)
        : parsed;
    if (failed?.error) {
        throw new ToolFailure(502, `Extraction failed: ${failed.error}`);
    }
    return parsed;
}

async function semanticExtract(ctx, markdown, query) {
    const chunks = semanticChunks(markdown);
    if (!chunks.length) return [];
    const { data } = await gen(ctx, "/v1/embeddings", {
        model: EMBEDDING_MODEL,
        input: [query, ...chunks],
    });
    const vectors = data.map(({ embedding }) => embedding);
    return rankBySimilarity(vectors[0], chunks, vectors.slice(1));
}

// --- one URL, by action -------------------------------------------------------

async function scrapeOne(ctx, url, mode) {
    switch (mode.kind) {
        case "extract": {
            const page = await getPage(ctx, url);
            return {
                success: true,
                url,
                title: page.title,
                fetcher: page.fetcher,
                extracted: await llmExtract(ctx, page.markdown, mode),
            };
        }
        case "css_extract": {
            let page = await getPage(ctx, url, { htmlNeeded: true });
            let rows = page.html ? cssExtract(page.html, mode.schema) : [];
            // A static page may lack what scripts add; look once more rendered.
            // fxtwitter has no HTML to select from and the browser only meets
            // the login wall, so it is not retried.
            if (!rows.length && page.fetcher === "fetch") {
                page = await getPage(ctx, url, { render: "browser" });
                rows = cssExtract(page.html, mode.schema);
            }
            return {
                success: true,
                url,
                title: page.title,
                fetcher: page.fetcher,
                extracted: rows,
                ...(!rows.length && { extractionEmpty: true }),
            };
        }
        case "semantic": {
            const page = await getPage(ctx, url);
            return {
                success: true,
                url,
                title: page.title,
                fetcher: page.fetcher,
                extracted: await semanticExtract(
                    ctx,
                    page.markdown,
                    mode.query,
                ),
            };
        }
        case "regex": {
            const page = await getPage(ctx, url, { htmlNeeded: true });
            return {
                success: true,
                url,
                title: page.title,
                fetcher: page.fetcher,
                extracted: regexExtract(
                    page.html ?? page.markdown,
                    mode.patterns,
                ),
            };
        }
        default: {
            const wantsHtml =
                mode.format === "html" ||
                mode.includeLinks ||
                mode.includeImages ||
                mode.includeTables ||
                mode.includeRawHtml;
            if (mode.contentFilter === "bm25" && !mode.filterQuery) {
                throw new ToolFailure(
                    422,
                    'contentFilter "bm25" needs a filterQuery.',
                );
            }
            const page = await getPage(ctx, url, {
                htmlNeeded: wantsHtml,
                images: mode.includeImages,
                render: mode.render,
                waitFor: mode.waitFor,
                jsCode: mode.jsCode,
                scrollFullPage: mode.scrollFullPage,
                processIframes: mode.processIframes,
                removeOverlays: mode.removeOverlays,
                screenshot: mode.screenshot,
                pdf: mode.pdf,
            });
            const markdown =
                mode.contentFilter === "bm25"
                    ? bm25Filter(page.markdown, mode.filterQuery)
                    : mode.contentFilter === "pruning"
                      ? prunedMarkdown(page.markdown)
                      : page.markdown;
            const body = cap(
                mode.format === "html" ? (page.html ?? "") : markdown,
            );
            return {
                success: true,
                url,
                title: page.title,
                fetcher: page.fetcher,
                [mode.format === "html" ? "html" : "markdown"]: body.text,
                ...(body.truncated && { truncated: true }),
                ...(mode.contentFilter && {
                    contentFilter: mode.contentFilter,
                }),
                ...(page.html &&
                    mode.includeRawHtml &&
                    mode.format !== "html" && {
                        rawHtml: cap(page.html).text,
                    }),
                ...(page.html &&
                    pageParts(page.html, url, {
                        links: mode.includeLinks,
                        images: mode.includeImages,
                        tables: mode.includeTables,
                    })),
                ...(page.html && { metadata: pageMetadata(page.html) }),
                ...(page.screenshot && {
                    screenshotBase64: page.screenshot.base64,
                    screenshotOmitted: page.screenshot.omitted,
                }),
                ...(page.pdf && {
                    pdfBase64: page.pdf.base64,
                    pdfOmitted: page.pdf.omitted,
                }),
            };
        }
    }
}

// Several URLs, as old Polli: failures are results, and the response and each
// item stay inside fixed sizes, dropping late items rather than cutting one.
async function scrapeMany(ctx, urls, mode) {
    const results = new Array(urls.length);
    let next = 0;
    const lane = async () => {
        while (next < urls.length) {
            const index = next++;
            try {
                results[index] = await scrapeOne(ctx, urls[index], mode);
            } catch (error) {
                results[index] = {
                    success: false,
                    url: urls[index],
                    error: error.message,
                };
            }
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(MULTI_CONCURRENCY, urls.length) }, lane),
    );
    const succeeded = results.filter(({ success }) => success).length;
    const failed = results.length - succeeded;
    const envelope = (items, omitted) => ({
        success: succeeded > 0,
        results: items,
        succeeded,
        failed,
        total: urls.length,
        resultsOmitted: omitted,
        responseTruncated: omitted > 0,
        responseLimitChars: MULTI_RESPONSE_CHARS,
        perItemLimitChars: MULTI_ITEM_CHARS,
    });
    const bounded = [];
    for (const item of results) {
        const size = JSON.stringify(item).length;
        const shown =
            size > MULTI_ITEM_CHARS
                ? {
                      success: item.success,
                      url: String(item.url).slice(0, 2000),
                      outputTruncated: true,
                      outputLimitChars: MULTI_ITEM_CHARS,
                      originalOutputChars: size,
                  }
                : item;
        const candidate = envelope(
            [...bounded, shown],
            results.length - bounded.length - 1,
        );
        if (JSON.stringify(candidate).length > MULTI_RESPONSE_CHARS) break;
        bounded.push(shown);
    }
    return envelope(bounded, results.length - bounded.length);
}

// --- files ------------------------------------------------------------------

async function parseFileTool(
    ctx,
    content,
    { fileType, instruction, patterns, complexity },
) {
    const result = parseFile(content, fileType, patterns);
    if (instruction) {
        try {
            result.llmExtracted = await complete(ctx, {
                system: "You are a precise data extraction assistant. Extract ONLY the requested information from the content. Be concise and structured. Use bullet points or JSON if appropriate. If the requested information is not found, say 'Not found'.",
                user: `Content:\n${content.slice(0, MAX_LLM_CHARS)}\n\n---\nExtract: ${instruction}`,
                complexity,
                temperature: 0.3,
            });
        } catch (error) {
            result.llmError = error.message;
        }
    }
    return { success: true, ...result };
}

async function fetchFile(urlText, timeoutMs) {
    const url = parseHttpUrl(urlText);
    let response;
    try {
        response = await fetch(url.href, {
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        throw new ToolFailure(
            /timeout/i.test(error.message) ? 504 : 502,
            /timeout/i.test(error.message)
                ? "Timeout fetching file"
                : error.message,
        );
    }
    if (!response.ok) throw new ToolFailure(502, `HTTP ${response.status}`);
    return readText(
        response,
        MAX_FILE_BYTES,
        () => new ToolFailure(422, "File is larger than 5 MiB."),
    );
}

// --- server -----------------------------------------------------------------

const complexity = z
    .enum(["low", "mid", "high"])
    .default("high")
    .describe("Model size for the extraction: low, mid or high.");
const timeoutSeconds = z
    .number()
    .int()
    .min(1)
    .max(DEFAULT_TIMEOUT_SECONDS)
    .default(DEFAULT_TIMEOUT_SECONDS);
const url = z.string().min(1).max(2000).describe("An http:// or https:// URL.");
const cssField = z.lazy(() =>
    z.looseObject({
        name: z.string(),
        selector: z.string().optional(),
        type: z
            .enum([
                "text",
                "attribute",
                "html",
                "nested",
                "list",
                "nested_list",
            ])
            .optional(),
        attribute: z.string().optional(),
        default: z.any().optional(),
        fields: z.array(cssField).optional(),
    }),
);
const cssSchema = z
    .looseObject({
        baseSelector: z.string().min(1),
        baseFields: z.array(cssField).optional(),
        fields: z.array(cssField),
    })
    .describe(
        'CSS schema, e.g. {"baseSelector":"article","fields":[{"name":"title","selector":"h2","type":"text"},{"name":"link","selector":"a","type":"attribute","attribute":"href"}]}.',
    );
const patterns = z
    .array(z.enum([...Object.keys(REGEX_PRESETS), "all"]))
    .min(1)
    .describe(
        "Presets: email, phone, url, date, currency, ip, hashtag, twitter, all.",
    );

function buildServer(env, deps, reportUsage, authorization) {
    const server = new McpServer(
        { name: "pollinations-scrape-mcp", version: "0.1.0" },
        {
            instructions:
                "Read live web pages and files: scrape to markdown, extract structured data with a model, a CSS schema or regex, rank passages by meaning, or read several URLs at once. A page that needs a login or blocks bots is reported as a failure, not returned as content. Pages are fetched from public networks only.",
            capabilities: { tools: {} },
        },
    );
    const annotations = { readOnlyHint: true, openWorldHint: true };

    // Runs one tool call, bills the browser time it used, and reports the
    // outcome in the usage receipt. Model calls are billed to the caller's key
    // by Gen, not here.
    const run = async (tool, timeout, work) => {
        const ctx = {
            session: createSession(env, deps),
            authorization,
            baseUrl: env.POLLINATIONS_BASE_URL ?? "https://gen.pollinations.ai",
            timeoutMs: timeout * 1000,
        };
        let failure;
        try {
            return json(await work(ctx));
        } catch (error) {
            failure =
                error instanceof ToolFailure
                    ? error
                    : new ToolFailure(502, `Scrape failed: ${error.message}`);
        } finally {
            await ctx.session.close();
            const seconds = ctx.session.seconds();
            reportUsage({
                cost: seconds * VISUALS_BROWSER_PRICE_PER_SECOND,
                tool,
                status: failure?.status ?? 200,
                adjustmentId: ADJUSTMENT_ID,
                adjustmentUnits: seconds,
                error: failure?.message,
            });
        }
        throw failure;
    };

    server.registerTool(
        "scrape",
        {
            description: `Read one URL as markdown (or HTML). Tries a plain fetch, then Jina Reader, then a real browser; x.com and twitter.com posts and profiles are read through fxtwitter; reddit.com blocks this service and returns an error. Set render "browser", waitFor (a CSS selector) or jsCode (run in the page before reading) for pages that build their content with scripts; scrollFullPage, processIframes, screenshot and pdf also use the browser, and cookie banners and modals are removed there unless removeOverlays is false. contentFilter trims the markdown to the part relevant to filterQuery (bm25) or drops boilerplate blocks (pruning). Screenshots and PDFs over 3 MiB are omitted. Output over ${MAX_OUTPUT_CHARS} characters is cut and marked truncated.`,
            inputSchema: z.object({
                url,
                format: z.enum(["markdown", "html"]).default("markdown"),
                includeLinks: z.boolean().default(false),
                includeImages: z.boolean().default(false),
                includeTables: z.boolean().default(false),
                includeRawHtml: z.boolean().default(false),
                render: z.enum(["auto", "browser"]).default("auto"),
                waitFor: z.string().max(500).optional(),
                jsCode: z.string().max(5000).optional(),
                scrollFullPage: z
                    .boolean()
                    .default(false)
                    .describe("Browser only: scroll to load lazy content."),
                processIframes: z
                    .boolean()
                    .default(false)
                    .describe("Browser only: append the content of iframes."),
                removeOverlays: z
                    .boolean()
                    .default(true)
                    .describe(
                        "Browser only: remove cookie banners and modals.",
                    ),
                screenshot: z
                    .boolean()
                    .default(false)
                    .describe(
                        "Return a full-page PNG as screenshotBase64 (browser).",
                    ),
                pdf: z
                    .boolean()
                    .default(false)
                    .describe("Return the page as pdfBase64 (browser)."),
                contentFilter: z
                    .enum(["bm25", "pruning"])
                    .optional()
                    .describe(
                        "bm25 keeps the markdown blocks most relevant to filterQuery; pruning drops short and link-heavy blocks.",
                    ),
                filterQuery: z.string().min(1).max(1000).optional(),
                timeoutSeconds,
            }),
            annotations,
        },
        (args) =>
            run("scrape", args.timeoutSeconds, (ctx) =>
                scrapeOne(ctx, args.url, { kind: "scrape", ...args }),
            ),
    );
    server.registerTool(
        "extract",
        {
            description:
                "Read one URL and have a model extract what the instruction asks, as JSON. Pass schema (a JSON Schema) to fix the shape. The model runs on the caller's own Pollinations key. The page text is limited to 24,000 characters.",
            inputSchema: z.object({
                url,
                instruction: z.string().min(1).max(2000),
                schema: z.looseObject({}).optional(),
                complexity,
                timeoutSeconds,
            }),
            annotations,
        },
        (args) =>
            run("extract", args.timeoutSeconds, (ctx) =>
                scrapeOne(ctx, args.url, { kind: "extract", ...args }),
            ),
    );
    server.registerTool(
        "css_extract",
        {
            description:
                "Read one URL and extract structured rows with a CSS schema: fast, no model. An empty result on a static page is retried once in a browser.",
            inputSchema: z.object({ url, schema: cssSchema, timeoutSeconds }),
            annotations,
        },
        (args) =>
            run("css_extract", args.timeoutSeconds, (ctx) =>
                scrapeOne(ctx, args.url, { kind: "css_extract", ...args }),
            ),
    );
    server.registerTool(
        "semantic",
        {
            description:
                "Read one URL and return the five passages (at least 20 words each) closest in meaning to the query, with similarity scores of 0.3 or more. Embeddings run on the caller's own Pollinations key.",
            inputSchema: z.object({
                url,
                query: z.string().min(1).max(1000),
                timeoutSeconds,
            }),
            annotations,
        },
        (args) =>
            run("semantic", args.timeoutSeconds, (ctx) =>
                scrapeOne(ctx, args.url, { kind: "semantic", ...args }),
            ),
    );
    server.registerTool(
        "regex",
        {
            description:
                "Read one URL and pull out emails, phone numbers, URLs, dates, currency amounts, IPs, hashtags or handles by preset. Defaults to email, url and phone.",
            inputSchema: z.object({
                url,
                patterns: patterns.default(["email", "url", "phone"]),
                timeoutSeconds,
            }),
            annotations,
        },
        (args) =>
            run("regex", args.timeoutSeconds, (ctx) =>
                scrapeOne(ctx, args.url, { kind: "regex", ...args }),
            ),
    );
    server.registerTool(
        "multi",
        {
            description: `Read up to ${MAX_MULTI_URLS} URLs, ${MULTI_CONCURRENCY} at a time. Each result is markdown, or one extraction applied to every URL: instruction (a model), cssSchema (CSS rows), patterns (regex presets) or query (semantic passages); pass at most one. A failed URL is a failed result, not a failed call. Each result is limited to ${MULTI_ITEM_CHARS} characters and the response to ${MULTI_RESPONSE_CHARS}; later results are omitted first.`,
            inputSchema: z.object({
                urls: z.array(url).min(1).max(MAX_MULTI_URLS),
                instruction: z.string().min(1).max(2000).optional(),
                schema: z.looseObject({}).optional(),
                cssSchema: cssSchema.optional(),
                patterns: patterns.optional(),
                query: z.string().min(1).max(1000).optional(),
                complexity,
                timeoutSeconds,
            }),
            annotations,
        },
        (args) =>
            run("multi", args.timeoutSeconds, (ctx) => {
                const strategies = [
                    args.cssSchema && {
                        kind: "css_extract",
                        schema: args.cssSchema,
                    },
                    args.patterns && { kind: "regex", patterns: args.patterns },
                    args.query && { kind: "semantic", query: args.query },
                    args.instruction && { kind: "extract", ...args },
                ].filter(Boolean);
                if (strategies.length > 1) {
                    throw new ToolFailure(
                        422,
                        "Pass only one of instruction, cssSchema, patterns or query.",
                    );
                }
                return scrapeMany(
                    ctx,
                    args.urls,
                    strategies[0] ?? { kind: "scrape", format: "markdown" },
                );
            }),
    );
    server.registerTool(
        "fetch_file",
        {
            description:
                "Download a text file (up to 5 MiB) from a URL and parse it as parse_file does: JSON and YAML are parsed, patterns are extracted, an instruction runs a model over it.",
            inputSchema: z.object({
                url,
                fileType: z
                    .enum(["text", "code", "json", "yaml", "log"])
                    .optional()
                    .describe("Detected from the URL when omitted."),
                instruction: z.string().min(1).max(2000).optional(),
                patterns: patterns.optional(),
                complexity,
            }),
            annotations,
        },
        (args) =>
            run("fetch_file", DEFAULT_TIMEOUT_SECONDS, async (ctx) =>
                parseFileTool(ctx, await fetchFile(args.url, ctx.timeoutMs), {
                    ...args,
                    fileType: args.fileType ?? fileTypeFromUrl(args.url),
                }),
            ),
    );
    server.registerTool(
        "parse_file",
        {
            description:
                "Parse text you already have: JSON and YAML become structured data, the type is detected for text (json, code, log), patterns are extracted by preset, and an instruction runs a model over it on the caller's own key.",
            inputSchema: z.object({
                content: z.string().min(1).max(MAX_FILE_BYTES),
                fileType: z
                    .enum(["text", "code", "json", "yaml", "log"])
                    .default("text"),
                instruction: z.string().min(1).max(2000).optional(),
                patterns: patterns.optional(),
                complexity,
            }),
            annotations,
        },
        (args) =>
            run("parse_file", DEFAULT_TIMEOUT_SECONDS, (ctx) =>
                parseFileTool(ctx, args.content, args),
            ),
    );
    return server;
}

/**
 * @param {{ launch: (env: any) => Promise<any> }} deps
 */
export function createWorker(deps) {
    return {
        // Private service binding only: Gen owns caller auth and debits the
        // usage receipt; it forwards the caller's key for the model tools.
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
                    buildServer(
                        env,
                        deps,
                        (reported) => {
                            usage = reported;
                        },
                        request.headers.get("authorization"),
                    ),
                { onerror: (error) => console.error(error) },
            );
            const response = await handler.fetch(request, requestBody);
            const body = await response.arrayBuffer();
            return withMcpUsageHeaders(new Response(body, response), usage);
        },
    };
}
