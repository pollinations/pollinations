// Pure helpers behind the scrape tools: bot and login-wall detection,
// HTML to markdown, CSS-schema and regex extraction, semantic ranking and file
// parsing. Behaviour follows the old Polli web scraper.
import { NodeHtmlMarkdown } from "node-html-markdown";
import { parse } from "node-html-parser";
import { parse as parseYaml } from "yaml";

const BOT_MARKERS = [
    "cloudflare",
    "captcha",
    "just a moment",
    "checking your browser",
    "access denied",
    "please enable javascript",
    "are you a robot",
    "security check",
    "ddos protection",
    "cf-browser-verification",
    "recaptcha",
];

// A short page or a 403/429/503 is a block, not content.
export function isBotBlocked(html, status) {
    if ([403, 429, 503].includes(status)) return true;
    if (html.length < 1500) {
        const lower = html.toLowerCase();
        return BOT_MARKERS.some((marker) => lower.includes(marker));
    }
    return false;
}

// A login wall answers 200 with page chrome and no article. Returning that as
// a successful scrape is worse than failing: it cannot be told apart from
// content and gets summarised.
const LOGIN_WALL_MARKERS = [
    "log in to x",
    "sign in to x",
    "sign up for twitter",
    "javascript is not available",
    "enable javascript and cookies to continue",
    "you must log in to continue",
    "please log in to continue",
    "attention required! | cloudflare",
    "verify you are human",
    "whoa there, pardner",
    "your request has been blocked",
];

export function looksLikeLoginWall(text) {
    if (!text) return false;
    const head = text.slice(0, 4000).toLowerCase();
    if (!LOGIN_WALL_MARKERS.some((marker) => head.includes(marker)))
        return false;
    // Long pages that merely mention logging in are usually real articles.
    return text.trim().length < 8000;
}

const converter = new NodeHtmlMarkdown({ maxConsecutiveNewlines: 2 });
const CHROME_TAGS = ["script", "style", "noscript", "nav", "footer", "aside"];

export function htmlToMarkdown(html, { images = false } = {}) {
    const root = parse(html);
    for (const node of root.querySelectorAll(
        images ? CHROME_TAGS.join(",") : [...CHROME_TAGS, "img"].join(","),
    )) {
        node.remove();
    }
    return converter.translate(root.toString()).trim();
}

export const pageTitle = (html) =>
    parse(html).querySelector("title")?.text.trim() ?? "";

// Same caps as the old response: 30 links of each kind, 20 images.
export function pageParts(html, baseUrl, { links, images, tables }) {
    const root = parse(html);
    const result = {};
    const absolute = (value) => {
        try {
            return new URL(value, baseUrl).href;
        } catch {
            return undefined;
        }
    };
    if (links) {
        const host = new URL(baseUrl).host;
        const internal = [];
        const external = [];
        for (const a of root.querySelectorAll("a[href]")) {
            const href = absolute(a.getAttribute("href"));
            if (!href?.startsWith("http")) continue;
            (new URL(href).host === host ? internal : external).push(href);
        }
        result.links = {
            internal: internal.slice(0, 30),
            external: external.slice(0, 30),
        };
    }
    if (images) {
        result.images = root
            .querySelectorAll("img[src]")
            .map((img) => absolute(img.getAttribute("src")))
            .filter(Boolean)
            .slice(0, 20);
    }
    if (tables) {
        const found = root.querySelectorAll("table").map((table) =>
            table
                .querySelectorAll("tr")
                .map((row) =>
                    row
                        .querySelectorAll("th,td")
                        .map((cell) => cell.text.trim()),
                )
                .filter((cells) => cells.length),
        );
        if (found.length) result.tables = found;
    }
    return result;
}

// --- CSS schema extraction (the old JsonCssExtractionStrategy) -------------

function readField(element, field) {
    // A field without a selector reads the element itself.
    const target = field.selector
        ? element.querySelector(field.selector)
        : element;
    // A list without a selector is the element itself.
    if (
        !field.selector &&
        (field.type === "list" || field.type === "nested_list")
    ) {
        return [
            field.type === "list"
                ? readLeaf(element, field)
                : readObject(element, field.fields ?? []),
        ];
    }
    if (field.type === "list") {
        return element
            .querySelectorAll(field.selector)
            .map((node) => readLeaf(node, field));
    }
    if (field.type === "nested_list") {
        return element
            .querySelectorAll(field.selector)
            .map((node) => readObject(node, field.fields ?? []));
    }
    if (!target) return field.default ?? null;
    if (field.type === "nested") return readObject(target, field.fields ?? []);
    return readLeaf(target, field);
}

function readLeaf(node, field) {
    if (field.type === "attribute" || field.attribute)
        return node.getAttribute(field.attribute) ?? field.default ?? null;
    if (field.type === "html") return node.innerHTML;
    return node.text.trim();
}

function readObject(element, fields) {
    return Object.fromEntries(
        fields.map((field) => [field.name, readField(element, field)]),
    );
}

export function cssExtract(html, schema) {
    if (!schema.baseSelector)
        throw new Error("schema.baseSelector is required.");
    return parse(html)
        .querySelectorAll(schema.baseSelector)
        .map((element) => ({
            ...Object.fromEntries(
                (schema.baseFields ?? []).map((field) => [
                    field.name,
                    readLeaf(element, field),
                ]),
            ),
            ...readObject(element, schema.fields ?? []),
        }));
}

// --- regex presets (Crawl4AI's names) ---------------------------------------

export const REGEX_PRESETS = {
    email: /[\w.+-]+@[\w-]+\.[\w.-]+/g,
    phone: /\+?\d[\d .()-]{7,}\d/g,
    url: /https?:\/\/[^\s'"<>]+/g,
    date: /\b\d{4}-\d{2}-\d{2}\b/g,
    currency:
        /[$€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:USD|EUR|GBP|JPY|CNY|RUB)\b/g,
    ip: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    hashtag: /#[A-Za-z0-9_]+/g,
    twitter: /@[A-Za-z0-9_]{1,15}/g,
};

const decodeEntities = (value) =>
    value
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&amp;/g, "&");

export function regexExtract(text, patterns) {
    const names = patterns.includes("all")
        ? Object.keys(REGEX_PRESETS)
        : patterns.map((name) => name.toLowerCase());
    const seen = new Set();
    const found = [];
    for (const name of names) {
        for (const match of text.matchAll(REGEX_PRESETS[name])) {
            // URLs found in markup carry HTML entities.
            const value = name === "url" ? decodeEntities(match[0]) : match[0];
            if (seen.has(`${name}\0${value}`)) continue;
            seen.add(`${name}\0${value}`);
            found.push({
                label: name,
                value,
                span: [match.index, match.index + match[0].length],
            });
        }
    }
    return found;
}

// --- semantic ranking --------------------------------------------------------

export const SEMANTIC_TOP_K = 5;
export const SEMANTIC_MIN_SIMILARITY = 0.3;
const MIN_CHUNK_WORDS = 20;
const MAX_SEMANTIC_CHUNKS = 100;
const MAX_CHUNK_CHARS = 2000;

export function semanticChunks(markdown) {
    return markdown
        .split(/\n\s*\n/)
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.split(/\s+/).length >= MIN_CHUNK_WORDS)
        .slice(0, MAX_SEMANTIC_CHUNKS)
        .map((chunk) => chunk.slice(0, MAX_CHUNK_CHARS));
}

export function rankBySimilarity(queryVector, chunks, vectors) {
    const norm = (v) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
    const queryNorm = norm(queryVector);
    return chunks
        .map((text, index) => ({
            text,
            similarity:
                vectors[index].reduce(
                    (sum, x, i) => sum + x * queryVector[i],
                    0,
                ) / (norm(vectors[index]) * queryNorm || 1),
        }))
        .filter(({ similarity }) => similarity >= SEMANTIC_MIN_SIMILARITY)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, SEMANTIC_TOP_K)
        .map(({ text, similarity }) => ({
            similarity: Math.round(similarity * 1000) / 1000,
            text,
        }));
}

// --- relevance filtering -----------------------------------------------------

const markdownBlocks = (markdown) =>
    markdown
        .split(/\n\s*\n/)
        .map((block) => block.trim())
        .filter(Boolean);

const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Okapi BM25 over the markdown blocks: keeps the BM25_TOP_K best blocks that
// share a term with the query, in page order.
const BM25_TOP_K = 10;
export function bm25Filter(markdown, query, k1 = 1.5, b = 0.75) {
    const blocks = markdownBlocks(markdown);
    const docs = blocks.map(words);
    const terms = [...new Set(words(query))];
    const average = docs.reduce((sum, d) => sum + d.length, 0) / docs.length;
    const scores = docs.map((doc) => {
        let score = 0;
        for (const term of terms) {
            const tf = doc.filter((w) => w === term).length;
            if (!tf) continue;
            const df = docs.filter((d) => d.includes(term)).length;
            const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
            score +=
                (idf * tf * (k1 + 1)) /
                (tf + k1 * (1 - b + (b * doc.length) / average));
        }
        return score;
    });
    const keep = new Set(
        scores
            .map((score, index) => ({ score, index }))
            .filter(({ score }) => score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, BM25_TOP_K)
            .map(({ index }) => index),
    );
    return blocks.filter((_, index) => keep.has(index)).join("\n\n");
}

// Drops navigation-like blocks: under 5 words, or mostly link text. Headings
// stay so the result keeps its structure.
export function prunedMarkdown(markdown) {
    return markdownBlocks(markdown)
        .filter((block) => {
            if (block.startsWith("#")) return true;
            const linkChars = [
                ...block.matchAll(/\[[^\]]*\]\([^)]*\)/g),
            ].reduce((sum, match) => sum + match[0].length, 0);
            return words(block).length >= 5 && linkChars / block.length <= 0.6;
        })
        .join("\n\n");
}

// --- parse_file --------------------------------------------------------------

export function detectFileType(content, declared) {
    if (declared !== "text") return declared;
    if (/^\s*[{[]/.test(content)) return "json";
    if (/def |import |class /.test(content)) return "code";
    if (/^\d{4}-\d{2}-\d{2}/m.test(content)) return "log";
    return "text";
}

export function fileTypeFromUrl(url) {
    const lower = url.toLowerCase();
    if (/\.(py|js|ts|java|cpp|c|go|rs)/.test(lower)) return "code";
    if (lower.includes(".json")) return "json";
    if (/\.(yaml|yml)/.test(lower)) return "yaml";
    if (lower.includes(".log")) return "log";
    return "text";
}

export function parseFile(content, fileType, patterns) {
    const detectedType = detectFileType(content, fileType);
    const result = {
        fileType,
        detectedType,
        length: content.length,
        content,
    };
    if (detectedType === "json" || detectedType === "yaml") {
        try {
            result.parsed =
                detectedType === "json"
                    ? JSON.parse(content)
                    : parseYaml(content);
            result.content = null;
        } catch (error) {
            result.parseError = error.message;
        }
    }
    if (patterns?.length) {
        result.extractedPatterns = regexExtract(content, patterns);
    }
    return result;
}

export function pageMetadata(html) {
    const root = parse(html);
    const meta = (selector) =>
        root.querySelector(selector)?.getAttribute("content") ?? undefined;
    return Object.fromEntries(
        Object.entries({
            title: pageTitle(html) || undefined,
            description: meta('meta[name="description"]'),
            author: meta('meta[name="author"]'),
            language: root.querySelector("html")?.getAttribute("lang"),
            "og:image": meta('meta[property="og:image"]'),
        }).filter(([, value]) => value),
    );
}
