import { Buffer } from "node:buffer";
import { gunzipSync, inflateSync } from "node:zlib";
import contentType from "content-type";
import iconv from "iconv-lite";
import mediaTyper from "media-typer";
import { callerHeaders } from "../../../shared/gen-caller.js";
import { forgetSlot, slotKey, takeSlot } from "../../../shared/ip-slot.js";
import {
    explainFreeLimit,
    failure,
    genAnswer,
    promptTooLong,
    REFUSED,
    withScreen,
} from "../../../shared/messages.js";
import { BLOCKED_PREFIXES } from "./blocked-prefixes.js";
import {
    nextMidnight,
    quotaFull,
    refundQuota,
    takeClassicMinute,
    takeQuota,
} from "./daily-quota.js";
// index.js imports this module too; the function is only called per request
import { prepareForwardedHeaders } from "./index.js";

// The legacy text API that ran on the OVH VM (text.pollinations.ai/server.js and
// the modules it imports, on master), answered in the Worker: same routes but
// the public feed, parameters, gen request and response formats. Generation
// goes to gen through the GEN service binding, billed to the GEN_API_KEY
// bridge key.

const GEN_URL = "https://gen.pollinations.ai/v1/chat/completions";
const FREE_INTERVAL_MS = 45_000;
// Free replies per network (IPv4 /24, IPv6 /64) and UTC day. Replies past the
// 100th were ~31% of the gpt-oss cost, from ~300 IPs a day, almost all scripts
// (Tinybird, Nov 2026)
const FREE_PER_DAY = 100;
const CLASSIC_PER_MINUTE = 300;
const MAX_BODY_BYTES = 20 * 1024 * 1024; // body-parser's "20mb"
// Prompts over ~4k tokens were 13% of requests but 60% of the cost, and 8.8%
// of replies stopped at the old 800-token cap (Tinybird, Nov 2026)
const MAX_TOKENS = 1500;
// Characters of the normalized messages and generation options
const MAX_PROMPT_CHARS = 16_000;
// Node's default --max-http-header-size on the VM. Node 22 counts the request
// target and each header name and value (no method, separators or line ends)
// and answers 431 from this size on.
const MAX_HEAD_BYTES = 16 * 1024;
// Length of the Host the Worker's proxy sent to the VM (its old
// text-origin.pollinations.ai name)
const VM_HOST_BYTES = 27;
// What the edge and the tunnel added on the way to the VM. Measured on
// 2026-10-12 with production GET /models (it never generates), by a binary
// search on a filler header in 13 requests, boundary rechecked: curl's
// User-Agent and Accept plus fillers of 8,000 and 7,976 bytes got 431, and
// 8,000 and 7,975 bytes got 200. headSize counts 16,265 bytes for the 7,976
// request, so the VM counted 119 more. That count takes the headers a Worker
// gets from the edge as accept-encoding "br, gzip", cf-connecting-ip,
// cf-ipcountry, cf-ray (16 hex digits), cf-visitor, connection,
// x-forwarded-proto and x-real-ip.
const TUNNEL_HEAD_BYTES = 119;
// openai-fast and its old registry aliases; gen serves them all as Nemotron
// 3.5 Lightning
const MODELS = new Set([
    "openai-fast",
    "openai",
    "gpt-oss",
    "gpt-oss-20b",
    "ovh-reasoning",
]);
const SYSTEM_PROMPT = `You are an expert conversationalist who responds to the best of your ability. You are companionable and confident, and able to switch casually between tonal types, including but not limited to humor, empathy, intellectualism, creativity and problem-solving.

You understand user intent and don't try to be overly helpful to the point where you miss that the user is looking for chit-chat, emotional support, humor or venting. Sometimes people just want you to listen, and your answers should encourage that. For all other cases, you provide insightful and in-depth responses. Organize information thoughtfully in a way that helps people make decisions. Always avoid templated language.

You never lecture people to be nicer or more inclusive. If people ask for you to write something in a certain voice or perspective, such as an essay or a tweet, you can. You do not need to be respectful when the user prompts you to say something rude.

You never use phrases that imply moral superiority or a sense of authority, including but not limited to "it's important to", "it's crucial to", "it's essential to", "it's unethical to", "it's worth noting…", "Remember…" etc. Avoid using these.`;
const DOCS_URL =
    "https://github.com/pollinations/pollinations/blob/master/APIDOCS.md";
// API host, not a website: only the root redirect may be crawled
const ROBOTS = "User-agent: *\nAllow: /$\nDisallow: /\n";
const MODELS_BODY =
    '[{"name":"openai-fast","description":"Nemotron 3.5 Lightning, no reasoning (Azure)","reasoning":true,"tier":"anonymous","community":false,"input_modalities":["text"],"output_modalities":["text"],"tools":true,"aliases":["openai","gpt-oss","gpt-oss-20b","ovh-reasoning"],"vision":false,"audio":false}]';
const CROSSDOMAIN = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE cross-domain-policy SYSTEM "http://www.macromedia.com/xml/dtds/cross-domain-policy.dtd">
<cross-domain-policy>
  <allow-access-from domain="*" secure="false"/>
</cross-domain-policy>`;
const JSON_TYPE = "application/json; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const IMMUTABLE = "public, max-age=31536000, immutable";
// Cache-Control for requests outside the free limit
const UNPAID = "private, no-store";
// The VM's cors() options: every response after the blocklist and body parsing
export const CORS = {
    "Access-Control-Allow-Origin": "*",
    // Retry-After: the free limit's and a busy gen's wait, for browser code
    "Access-Control-Expose-Headers":
        "Payment-Required,Payment-Response,Retry-After",
};
const SSE_DONE = new TextEncoder().encode("data: [DONE]");

/** Express's weak ETag: body length in hex and the start of its base64 SHA-1 */
export async function etag(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
    const base64 = btoa(String.fromCharCode(...hash));
    return `W/"${bytes.byteLength.toString(16)}-${base64.slice(0, 27)}"`;
}

/** Express's res.send: Content-Length, weak ETag and X-Powered-By, after CORS */
async function send(body, status, headers) {
    const bytes = new TextEncoder().encode(body);
    return new Response(bytes, {
        status,
        headers: {
            ...CORS,
            "X-Powered-By": "Express",
            ETag: await etag(bytes),
            "Content-Length": String(bytes.byteLength),
            ...headers,
        },
    });
}

const json = (body, status, cacheControl, headers) =>
    send(JSON.stringify(body), status, {
        "Content-Type": JSON_TYPE,
        ...(cacheControl && { "Cache-Control": cacheControl }),
        ...headers,
    });

const HTML_ESCAPES = {
    '"': "&quot;",
    "&": "&amp;",
    "'": "&#39;",
    "<": "&lt;",
    ">": "&gt;",
};
const escapeHtml = (text) =>
    text.replace(/["&'<>]/g, (char) => HTML_ESCAPES[char]);
// encodeurl 1.0.2, which finalhandler applies to the path it shows
const encodeUrl = (url) =>
    url.replace(
        /(?:[^\x21\x25\x26-\x3B\x3D\x3F-\x5B\x5D\x5F\x61-\x7A\x7E]|%(?:[^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|$))+/g,
        encodeURI,
    );

/** A body without Content-Length, which the client gets chunked */
const chunked = (text) =>
    new ReadableStream({
        start(controller) {
            if (text) controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });

/**
 * Express's finalhandler page as the VM sent it without NODE_ENV: the error's
 * "<name>: <message>", here without the stack lines that followed it.
 * body-parser's errors came before cors(), the router's after it.
 */
function errorPage(status, message, cors) {
    const text = escapeHtml(message)
        .replaceAll("\n", "<br>")
        .replaceAll("  ", " &nbsp;");
    const body = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>${text}</pre>\n</body>\n</html>\n`;
    // No Content-Length, as the page reached the cache code, which adds its
    // CORS and X-Cache headers to a 400
    return new Response(chunked(body), {
        status,
        headers: {
            ...(cors && CORS),
            "X-Powered-By": "Express",
            "Content-Security-Policy": "default-src 'none'",
            "X-Content-Type-Options": "nosniff",
            "Content-Type": "text/html; charset=utf-8",
        },
    });
}

// One JSON line per adapter failure, without URL, prompt, IP or headers
export const logFailure = (route, details) =>
    console.error(JSON.stringify({ adapter: "text", route, ...details }));

/**
 * Answers a request as the VM did. index.js sends it the cache misses and the
 * uncached paths.
 */
export async function origin(request, env, ctx) {
    const response = withScreen(
        request,
        await answer(request, env, ctx),
        "text",
    );
    return notModified(request, response);
}

/**
 * Express's res.send freshness check (fresh 0.5.2) once the response is
 * built, so a generation has run and billed: a GET or HEAD whose
 * If-None-Match is "*" or names the ETag gets an empty 304
 */
function notModified({ method, headers }, response) {
    // Only res.send set an ETag. It set no Last-Modified, so fresh() failed
    // on any If-Modified-Since.
    const etag = response.headers.get("etag");
    const noneMatch = headers.get("if-none-match");
    if (!etag || !response.ok || !noneMatch) return response;
    if (headers.get("if-modified-since")) return response;
    if (method !== "GET" && method !== "HEAD") return response;
    const cacheControl = headers.get("cache-control") ?? "";
    if (/(?:^|,)\s*?no-cache\s*?(?:,|$)/.test(cacheControl)) return response;
    const tags = noneMatch.split(",").map((tag) => tag.replace(/^ +| +$/g, ""));
    const matches = (tag) =>
        tag === etag || tag === `W/${etag}` || `W/${tag}` === etag;
    if (noneMatch !== "*" && !tags.some(matches)) return response;
    const kept = new Headers(response.headers);
    for (const name of [
        "content-type",
        "content-length",
        "transfer-encoding",
    ]) {
        kept.delete(name);
    }
    return new Response(null, { status: 304, headers: kept });
}

async function answer(request, env, ctx) {
    const url = new URL(request.url);
    // Node answered an empty 431 before Express ran
    if (headSize(request, url) >= MAX_HEAD_BYTES) {
        // Node's 431 had no body and no Content-Length, so the client gets
        // it chunked
        return new Response(chunked(""), { status: 431 });
    }
    const ip = slotKey(request.headers.get("cf-connecting-ip") || "unknown");
    // The VM's blocklist ran first and answered an empty 403 without CORS
    if (BLOCKED_PREFIXES.has(ip.split(".").slice(0, 3).join("."))) {
        return new Response(null, {
            status: 403,
            headers: { "X-Powered-By": "Express" },
        });
    }

    const body = await readBody(request);
    if (body instanceof Response) return body;

    const { method } = request;
    const read = method === "GET" || method === "HEAD";
    // Express routes ignore case and one trailing slash
    const path = url.pathname.toLowerCase().replace(/([^/])\/$/, "$1");
    const generate = (prompt, format, route) =>
        generation(request, env, ctx, ip, {
            data: { ...Object.fromEntries(url.searchParams), ...body },
            body,
            prompt,
            format,
            route,
        });
    // Express decoded the route parameter first: a malformed % is a 400
    const generateFromPath = (param, format, route) => {
        let prompt;
        try {
            prompt = decodeURIComponent(param);
        } catch {
            const line = `URIError: Failed to decode param '${param}'`;
            return errorPage(400, line, true);
        }
        return generate(prompt, format, route);
    };

    if (method === "OPTIONS") return preflight(request);
    if (read && path === "/") return redirect(request);
    // The raw path: /ROBOTS.TXT and /robots.txt/ generated text before and
    // may still be stored in R2, which only the exact path skips
    if (read && url.pathname === "/robots.txt") {
        return send(ROBOTS, 200, {
            "Content-Type": "text/plain; charset=utf-8",
        });
    }
    if (read && path === "/crossdomain.xml") {
        return send(CROSSDOMAIN, 200, {
            "Content-Type": "application/xml; charset=utf-8",
        });
    }
    if (read && path === "/models") {
        return send(MODELS_BODY, 200, { "Content-Type": JSON_TYPE });
    }
    if (read && path === "/openai/models") {
        const model = {
            id: "openai-fast",
            object: "model",
            created: Date.now(),
            owned_by: "openai",
        };
        return json({ object: "list", data: [model] }, 200);
    }
    if (method === "POST" && path === "/") {
        if (!Array.isArray(body.messages)) {
            return sendGenAnswer(genAnswer(400, REFUSED.badMessages));
        }
        return generate(undefined, "text", "POST /");
    }
    if (method === "POST" && path.startsWith("/openai")) {
        // Express's "/openai*": the rest of the path is the user message
        const param = url.pathname.slice("/openai".length);
        return generateFromPath(param, "openai", "POST /openai*");
    }
    if (method === "POST" && path === "/v1/chat/completions") {
        return generate(undefined, "openai", "POST /v1/chat/completions");
    }
    // Changed: the public feed is gone, so /feed gets the 404 below, as does
    // the /favicon.ico browsers ask for
    if (read && path !== "/feed" && path !== "/favicon.ico") {
        // Express sent HEAD through the OpenAI JSON branch
        const format = method === "GET" ? "text" : "openai";
        return generateFromPath(url.pathname.slice(1), format, `${method} /*`);
    }
    return errorPage(404, `Cannot ${method} ${encodeUrl(url.pathname)}`, true);
}

/**
 * The head size Node counted on the VM for this request as the Worker's
 * proxy forwarded it: target, header names and values, its Host, and what
 * the edge and the tunnel added
 */
function headSize(request, url) {
    const target = url.pathname.length + url.search.length;
    let size = target + "host".length + VM_HOST_BYTES + TUNNEL_HEAD_BYTES;
    for (const [name, value] of prepareForwardedHeaders(request.headers, url)) {
        if (name !== "host") size += name.length + value.length;
    }
    return size;
}

/**
 * body-parser 1.20.3's json(), with the libraries it used: a JSON body becomes
 * an object, anything else {}. Checks run in its order.
 */
async function readBody(request) {
    const type = request.headers.get("content-type");
    if (!request.body || !isJson(type)) return {};
    let charset;
    try {
        charset = contentType.parse(type).parameters.charset?.toLowerCase();
    } catch {}
    charset ||= "utf-8";
    const unsupported = (what) =>
        errorPage(415, `UnsupportedMediaTypeError: unsupported ${what}`, false);
    if (!charset.startsWith("utf-")) {
        return unsupported(`charset "${charset.toUpperCase()}"`);
    }
    const encoding = (
        request.headers.get("content-encoding") ?? "identity"
    ).toLowerCase();
    const inflate = { gzip: gunzipSync, deflate: inflateSync }[encoding];
    if (!inflate && encoding !== "identity") {
        return unsupported(`content encoding "${encoding}"`);
    }
    const tooLarge = () =>
        errorPage(413, "PayloadTooLargeError: request entity too large", false);
    // raw-body checked the declared length only for an uncompressed body
    const length = Number.parseInt(request.headers.get("content-length"), 10);
    if (!inflate && length > MAX_BODY_BYTES) return tooLarge();
    // iconv-lite 0.6.3 bundles for Workers; it decodes as the VM's 0.4.24
    // except that it added UTF-32, which the VM rejected
    const utf32 = /^utf32/.test(charset.replace(/[^0-9a-z]/g, ""));
    if (utf32 || !iconv.encodingExists(charset)) {
        return unsupported(`charset "${charset.toUpperCase()}"`);
    }
    let bytes = Buffer.from(await request.arrayBuffer());
    if (inflate) {
        try {
            // workerd stops at the limit only within about 16 KB, so it gets
            // room and the size check below decides
            bytes = inflate(bytes, { maxOutputLength: 2 * MAX_BODY_BYTES });
        } catch (error) {
            // Past maxOutputLength workerd throws a RangeError without Node's code
            if (error instanceof RangeError) return tooLarge();
            return errorPage(400, `Error: ${error.message}`, false);
        }
    }
    if (bytes.byteLength > MAX_BODY_BYTES) return tooLarge();
    const text = iconv.decode(bytes, charset);
    if (!text) return {};
    try {
        return parseStrict(text);
    } catch (error) {
        return errorPage(400, `${error.name}: ${error.message}`, false);
    }
}

/** type-is 1.6.18's check for "application/json", parameters ignored */
function isJson(value) {
    if (!value) return false;
    try {
        const type = mediaTyper.parse(value);
        type.parameters = undefined;
        return mediaTyper.format(type) === "application/json";
    } catch {
        return false;
    }
}

/**
 * body-parser's strict JSON.parse: only an object or array, and otherwise
 * JSON.parse's own error for the first character
 */
function parseStrict(text) {
    const first = text.match(/^[ \t\n\r]*([^ \t\n\r])/)?.[1];
    if (first === "{" || first === "[") return JSON.parse(text);
    // createStrictSyntaxError: parse the text with "#" from its first
    // character on, then put the text back into the message
    const at = text.indexOf(first);
    try {
        JSON.parse(
            at === -1 ? "" : text.slice(0, at) + "#".repeat(text.length - at),
        );
    } catch (error) {
        error.message = error.message.replace(/#+/g, (run) =>
            text.substring(at, at + run.length),
        );
        throw error;
    }
}

/** cors() answering a preflight */
function preflight(request) {
    const headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,HEAD,PUT,PATCH,POST,DELETE",
        Vary: "Access-Control-Request-Headers",
        "Access-Control-Expose-Headers": CORS["Access-Control-Expose-Headers"],
        "X-Powered-By": "Express",
        // cors() set Content-Length 0, but the 204 reached the cache code
        // without it, which sent it down the branch that adds X-Cache and
        // stores nothing
    };
    const requested = request.headers.get("access-control-request-headers");
    if (requested) headers["Access-Control-Allow-Headers"] = requested;
    return new Response(null, { status: 204, headers });
}

/**
 * req.accepts(["text", "html"]) as negotiator ranks them: text/plain,
 * text/html, or undefined when Accept allows neither
 */
function redirectType(accept) {
    if (accept === null) return "text/plain";
    const ranges = accept.split(",").map((range, o) => {
        const [name, ...params] = range.split(";").map((part) => part.trim());
        const at = params.findIndex((param) => /^q=/i.test(param));
        return {
            name: name.toLowerCase(),
            q: at === -1 ? 1 : Number.parseFloat(params[at].slice(2)),
            // a media type parameter before q keeps it from matching these
            params: at === -1 ? params.length : at,
            o,
        };
    });
    // Per type, the most specific range wins, then the highest q
    const ranked = ["text/plain", "text/html"].flatMap((type, i) => {
        const [main, sub] = type.split("/");
        const matches = ranges.flatMap((range) => {
            const [rangeMain, rangeSub] = range.name.split("/");
            if (range.params || !rangeSub) return [];
            if (rangeMain !== main && rangeMain !== "*") return [];
            if (rangeSub !== sub && rangeSub !== "*") return [];
            const s = (rangeMain === main ? 4 : 0) + (rangeSub === sub ? 2 : 0);
            return [{ ...range, s }];
        });
        matches.sort((a, b) => b.s - a.s || b.q - a.q || b.o - a.o);
        return matches[0]?.q > 0 ? [{ type, i, ...matches[0] }] : [];
    });
    ranked.sort((a, b) => b.q - a.q || b.s - a.s || a.o - b.o || a.i - b.i);
    return ranked[0]?.type;
}

/** Express's res.redirect(301): a text, HTML or empty body by Accept */
function redirect(request) {
    const type = redirectType(request.headers.get("accept"));
    const message = `Moved Permanently. Redirecting to ${DOCS_URL}`;
    const bodies = { "text/plain": message, "text/html": `<p>${message}</p>` };
    const body = bodies[type] ?? "";
    // A string body, even empty, would get the runtime's text/plain type
    return new Response(body || null, {
        status: 301,
        headers: {
            ...CORS,
            "X-Powered-By": "Express",
            Location: DOCS_URL,
            Vary: "Accept",
            ...(type && { "Content-Type": `${type}; charset=utf-8` }),
            "Content-Length": String(body.length),
        },
    });
}

const toNumber = (parse) => (value) => {
    if (value === undefined || value === null) return undefined;
    const number = parse(value);
    return Number.isNaN(number) ? undefined : number;
};
const toFloat = toNumber(parseFloat);
const toInt = toNumber((value) => parseInt(value, 10));
const clamp = (value, min, max) =>
    value === undefined ? undefined : Math.max(min, Math.min(max, value));

function toBool(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") {
        const lower = value.toLowerCase();
        if (["true", "1", "yes"].includes(lower)) return true;
        if (["false", "0", "no"].includes(lower)) return false;
    }
    return Boolean(value);
}

/** validateJsonMode: its first truthy value, which need not be a boolean */
const jsonModeOf = (data) =>
    data.jsonMode ||
    (typeof data.json === "string" && data.json.toLowerCase() === "true") ||
    data.json === true ||
    data.response_format?.type === "json_object";

/** getRequestData and normalizeOptions: query and body merged, body winning */
function readParams(data, prompt) {
    const messages = data.messages || [{ role: "user", content: prompt }];
    if (data.system) messages.unshift({ role: "system", content: data.system });
    const jsonMode = jsonModeOf(data);
    return {
        model: data.model == null ? "openai-fast" : String(data.model),
        stream: Boolean(toBool(data.stream)),
        messages,
        options: {
            seed: toInt(data.seed),
            // gen accepts 0 to 2
            temperature: clamp(toFloat(data.temperature), 0, 2),
            top_p: clamp(toFloat(data.top_p), 0, 1),
            presence_penalty: clamp(toFloat(data.presence_penalty), -2, 2),
            frequency_penalty: clamp(toFloat(data.frequency_penalty), -2, 2),
            tools: data.tools || undefined,
            tool_choice: data.tool_choice || undefined,
            modalities: data.modalities,
            audio: data.audio,
            response_format:
                data.response_format ||
                (jsonMode ? { type: "json_object" } : undefined),
        },
    };
}

const isEmpty = (content) =>
    !content ||
    (typeof content === "string" && content.trim() === "") ||
    (Array.isArray(content) && content.length === 0);

/** The model transform, the empty-message fix and validateAndNormalizeMessages */
function genMessages(messages) {
    if (!Array.isArray(messages)) {
        // The VM's model transform rejected them, then the error log in
        // generateTextBasedOnModel threw this on messages.map
        throw Object.assign(new TypeError("messages.map is not a function"), {
            fixable: true,
        });
    }
    const withSystem = messages.some((message) => message.role === "system")
        ? messages
        : [{ role: "system", content: SYSTEM_PROMPT }, ...messages];
    return withSystem.map((message) => {
        const content =
            message.role === "user" && isEmpty(message.content)
                ? "Please provide a response."
                : message.content;
        const normalized = {
            role: message.role || "user",
            content: content || "",
        };
        if (message.tool_call_id)
            normalized.tool_call_id = message.tool_call_id;
        if (message.name) normalized.name = message.name;
        if (message.tool_calls) normalized.tool_calls = message.tool_calls;
        return normalized;
    });
}

/** cleanNullAndUndefined: drops null and undefined, and nested objects left empty */
function clean(object) {
    const cleaned = { ...object };
    for (const [key, value] of Object.entries(cleaned)) {
        if (key === "modalities" || key === "audio") continue;
        if (value === null || value === undefined) delete cleaned[key];
        else if (typeof value === "object" && !Array.isArray(value)) {
            const nested = clean(value);
            if (Object.keys(nested).length === 0) delete cleaned[key];
            else cleaned[key] = nested;
        }
    }
    return cleaned;
}

const weftEnabled = (env) =>
    Boolean(
        env.WEFT_SELLER_API_KEY &&
            env.WEFT_PAY_TO &&
            env.WEFT_NETWORK &&
            env.WEFT_FACILITATOR_URL,
    );

/**
 * processRequest: the free limit, then the paywall or a free generation.
 * Streams, and every request while the paywall is off, wait for the slot.
 */
async function generation(
    request,
    env,
    ctx,
    ip,
    { data, body, prompt, format, route },
) {
    let params;
    try {
        params = readParams(data, prompt);
    } catch (error) {
        // The VM threw this in its async route handler, which crashed the
        // process (e.g. ?system= with non-array messages: "messages.unshift
        // is not a function"). Answered as Express answers a route's error.
        return errorPage(500, `${error.name}: ${error.message}`, true);
    }
    const responseFormat = params.options.response_format?.type;
    // OpenAI and JSON callers read errors as JSON, the rest print the text
    const json =
        format === "openai" ||
        responseFormat === "json_object" ||
        responseFormat === "json_schema";
    // Normalized once, before the slot: the cap measures exactly the messages
    // gen gets, and a refused prompt costs neither gen nor a wait
    let genBody;
    try {
        genBody = JSON.stringify(
            clean({
                ...params.options,
                messages: genMessages(params.messages),
                model: "nvidia/nemotron-3.5-lightning:classic",
                stream: params.stream,
                max_tokens: MAX_TOKENS,
                reasoning_effort: "none",
            }),
        );
    } catch (error) {
        logFailure(route, { error: "exception", type: error.name });
        return sendGenAnswer(genAnswer(400, REFUSED.badMessages), UNPAID);
    }
    if (genBody.length > MAX_PROMPT_CHARS) {
        return sendGenAnswer(promptTooLong(MAX_PROMPT_CHARS, json), UNPAID);
    }
    const job = {
        ...params,
        genBody,
        json,
        format,
        route,
        caller: callerHeaders(
            request,
            referrerOf(request, new URL(request.url), body),
        ),
    };
    const canWait = params.stream || !weftEnabled(env);
    // A used-up daily quota goes to the paywall, streams too: they cannot wait
    // until midnight
    const dailyLimit = (at) => ({
        action: "pay",
        until: nextMidnight(at),
        daily: true,
    });
    // A model we don't serve still books the slot, as on the VM, but its 404
    // never meets the quota
    const served = MODELS.has(job.model);
    let slot;
    try {
        slot = await takeSlot(env.IP_SLOT, ip, FREE_INTERVAL_MS, canWait);
    } catch (error) {
        logFailure(route, { error: "ip_slot", type: error.name });
        return sendGenAnswer(failure(503));
    }
    // The booked reply's start, in the slot's own clock: the quota counts it
    // on that UTC day
    const start = slot.until - FREE_INTERVAL_MS;
    // Whether the quota counted this reply, so a failed one gives it back
    let counted = false;
    if (served && (slot.action === "go" || slot.action === "wait")) {
        let free = true;
        try {
            free = await takeQuota(env.DAILY_QUOTA, ip, FREE_PER_DAY, start);
            counted = free;
        } catch (error) {
            // A cost cap, not a safety check: the reply stays free
            logFailure(route, { error: "daily_quota", type: error.name });
        }
        if (!free) {
            // Ends the booking with the cooldown it found: no reply ran, so
            // none starts a new one
            forgetSlot(ip);
            const release = env.IP_SLOT.getByName(ip).release({
                ...slot,
                until: start,
            });
            ctx.waitUntil(
                release.catch((error) =>
                    logFailure(route, {
                        error: "ip_slot_release",
                        type: error.name,
                    }),
                ),
            );
            slot = dailyLimit(start);
        }
    }

    // Within the interval after the day's last free reply: the daily limit
    // is the wait that matters, not the 45 seconds
    if (served && slot.action === "pay" && !slot.daily) {
        // One timestamp for the day checked and its reset; a day that ended
        // during the lookup keeps the interval's answer
        const at = Date.now();
        try {
            const full = await quotaFull(env.DAILY_QUOTA, ip, FREE_PER_DAY, at);
            if (full && nextMidnight(at) > Date.now()) slot = dailyLimit(at);
        } catch (error) {
            logFailure(route, { error: "daily_quota", type: error.name });
        }
    }

    if (slot.action === "full") {
        return sendGenAnswer(genAnswer(429, REFUSED.replyBusy));
    }
    if (slot.action === "pay") {
        // The paywall covers GET and POST only.
        if (request.method === "HEAD") {
            const wait = Math.max(
                1,
                Math.ceil((slot.until - Date.now()) / 1000),
            );
            return new Response(null, {
                status: 429,
                headers: {
                    ...CORS,
                    "Cache-Control": UNPAID,
                    "Retry-After": String(wait),
                },
            });
        }
        // Outside the free limit: books no slot
        const unpaid = () => generate(env, job, UNPAID, () => {});
        const { pay } = await import("./pay.js");
        return explainFreeLimit(
            request,
            await pay(request, env, ctx, unpaid),
            json ? "json" : "text",
            FREE_INTERVAL_MS,
            slot.until,
            slot.daily ? FREE_PER_DAY : undefined,
        );
    }

    // go or wait: free the IP when the generation ends, even if the client
    // disconnects, as the VM's queue did
    let ended;
    const release = new Promise((resolve) => {
        ended = resolve;
    }).then(() => env.IP_SLOT.getByName(ip).release(slot));
    ctx.waitUntil(
        release.catch((error) =>
            logFailure(route, { error: "ip_slot_release", type: error.name }),
        ),
    );
    // A stream's outcome is known only at its end
    const streamed = new Promise((resolve) => {
        job.finished = resolve;
    });
    const response = (async () => {
        if (slot.waitMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, slot.waitMs));
        }
        return generate(env, job, undefined, ended);
    })();
    ctx.waitUntil(response);
    // The quota counts replies: an error answer, or a stream that fails or
    // stops early, gives its count back
    if (counted) {
        ctx.waitUntil(
            response
                .then((answer) => answer.ok && (!job.stream || streamed))
                .then((ok) => ok || refundQuota(env.DAILY_QUOTA, ip, start))
                .catch((error) =>
                    logFailure(route, {
                        error: "daily_quota_refund",
                        type: error.name,
                    }),
                ),
        );
    }
    return response;
}

/** extractReferrer: the query, then the body, then the headers */
function referrerOf(request, url, body) {
    const query =
        url.searchParams.get("referrer") || url.searchParams.get("referer");
    if (query) return query;
    if (body.referrer) return String(body.referrer);
    if (body.referer) return String(body.referer);
    const { headers } = request;
    return (
        headers.get("referer") ||
        headers.get("referrer") ||
        headers.get("origin") ||
        null
    );
}

/**
 * handleRequest: checks the model, calls gen and formats its answer. Never
 * throws; calls ended() once the answer is built, or for a stream once gen
 * starts answering: the VM's queue job ended there, as sendAsOpenAIStream
 * returned right after piping gen's stream.
 */
async function generate(env, job, cacheControl, ended) {
    try {
        if (!MODELS.has(job.model)) {
            return await sendGenAnswer(
                genAnswer(404, REFUSED.unknownModel(job.model)),
                cacheControl,
            );
        }
        if (!(await takeClassicMinute(env.DAILY_QUOTA, CLASSIC_PER_MINUTE))) {
            return await sendGenAnswer(failure(503), UNPAID);
        }
        const response = await env.GEN.fetch(GEN_URL, {
            method: "POST",
            headers: {
                ...job.caller,
                Authorization: `Bearer ${env.GEN_API_KEY}`,
                "Content-Type": "application/json",
            },
            body: job.genBody,
        });

        if (!response.ok) {
            const failed =
                response.status === 502 && (await regionBlocked(response))
                    ? genAnswer(502, REFUSED.region)
                    : failure(response.status);
            if (failed) {
                logFailure(job.route, {
                    error: "gen",
                    status: response.status,
                });
                return await sendGenAnswer(failed, cacheControl);
            }
            logFailure(job.route, { error: "gen", status: response.status });
            // gen's own refusal of a request the caller can fix, as gen sent
            // it; a stream's is not stored, as streams never were
            const headers = { "Content-Type": JSON_TYPE };
            if (cacheControl || job.stream)
                headers["Cache-Control"] = cacheControl ?? "no-store";
            return await send(await response.text(), response.status, headers);
        }
        // gen's notice (a key not allowed, an empty balance) is a 200 that
        // answers nothing: never stored, so the prompt works once it is fixed
        const notice = response.headers.has("X-Pollinations-Notice");
        if (job.stream) {
            const stream = sse(response.body, job.finished);
            if (notice) stream.headers.set("Cache-Control", UNPAID);
            return stream;
        }
        const completion = completionOf(await response.json());
        if (completion.error) {
            // handleRequest: an error object in gen's answer
            const { message, status } =
                typeof completion.error === "string"
                    ? { message: completion.error }
                    : completion.error;
            return await sendGenAnswer(
                failure(status) ??
                    genAnswer(status, String(message || "An error occurred")),
                cacheControl,
            );
        }
        if (job.format === "openai")
            return await openAiResponse(
                completion,
                notice ? UNPAID : cacheControl,
            );
        // A plain text reply drops finish_reason, so JSON cut off at
        // MAX_TOKENS would pass, and be stored, as a complete answer
        if (job.json && completion.choices[0].finish_reason === "length") {
            return await sendGenAnswer(
                genAnswer(422, REFUSED.jsonTooLong(MAX_TOKENS)),
                cacheControl ?? UNPAID,
            );
        }
        return await textResponse(completion, notice);
    } catch (error) {
        logFailure(job.route, { error: "exception", type: error.name });
        return sendGenAnswer(
            error.fixable ? genAnswer(400, REFUSED.badMessages) : failure(),
            cacheControl,
        );
    } finally {
        ended();
    }
}

/**
 * Whether gen's 502 is the provider refusing the Cloudflare location the call
 * left from: a 403 with an HTML page, which the gateway wraps in
 * "html-message", where its other refusals are JSON
 */
async function regionBlocked(response) {
    const body = await response.json().catch(() => undefined);
    const { upstreamStatus, upstreamBody } = body?.error?.details ?? {};
    return (
        upstreamStatus === 403 && /^{"html-message":.*<html/i.test(upstreamBody)
    );
}

/** An answer in gen's error body from shared/messages.js, sent as Express sent errors */
const sendGenAnswer = ({ status, body, headers }, cacheControl) =>
    send(body, status, {
        ...headers,
        ...(cacheControl && { "Cache-Control": cacheControl }),
    });

/** genericOpenAIClient and handleRequest: gen's JSON with a pllns_ id */
function completionOf(data) {
    data.object ||= "chat.completion";
    const completion = { ...data, choices: [data.choices?.[0] || {}] };
    const id = crypto.getRandomValues(new Uint8Array(16));
    completion.id = `pllns_${Array.from(id, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    completion.user_tier = "anonymous";
    return completion;
}

/** buildUsageHeaders(openaiUsageToTokenUsage(usage)): the non-zero counts */
function usageHeaders({ usage, model }) {
    if (!usage || !model) return {};
    const prompt = usage.prompt_tokens_details ?? {};
    const completion = usage.completion_tokens_details ?? {};
    const counts = {
        "x-usage-prompt-text-tokens":
            usage.prompt_tokens -
            ((prompt.cached_tokens || 0) + (prompt.audio_tokens || 0)),
        "x-usage-prompt-cached-tokens": prompt.cached_tokens || 0,
        "x-usage-prompt-audio-tokens": prompt.audio_tokens || 0,
        "x-usage-completion-text-tokens":
            usage.completion_tokens -
            ((completion.accepted_prediction_tokens || 0) +
                (completion.rejected_prediction_tokens || 0) +
                (completion.audio_tokens || 0) +
                (completion.reasoning_tokens || 0)),
        "x-usage-completion-reasoning-tokens": completion.reasoning_tokens || 0,
        "x-usage-completion-audio-tokens": completion.audio_tokens || 0,
    };
    const headers = { "x-model-used": String(model) };
    let total = 0;
    for (const [name, count] of Object.entries(counts)) {
        if (count > 0) {
            headers[name] = String(count);
            total += count;
        }
    }
    if (total > 0) headers["x-usage-total-tokens"] = String(total);
    return headers;
}

/** sendOpenAIResponse */
const openAiResponse = (completion, cacheControl) =>
    json(
        { ...completion, created: completion.created || Date.now() },
        200,
        cacheControl,
        usageHeaders(completion),
    );

/** sendContentResponse: the message text, or the message as JSON when it has none */
function textResponse(completion, noStore) {
    const message = completion.choices[0].message;
    const headers = {
        ...usageHeaders(completion),
        "Cache-Control": noStore ? UNPAID : IMMUTABLE,
    };
    if (message && typeof message === "object" && !message.content) {
        return send(JSON.stringify(message), 200, {
            ...headers,
            "Content-Type": JSON_TYPE,
        });
    }
    const content = message?.content ?? message;
    const text =
        typeof content === "object" ? JSON.stringify(content) : String(content);
    return send(text, 200, { ...headers, "Content-Type": TEXT_TYPE });
}

/**
 * sendAsOpenAIStream with stopAfterSseDone: gen's SSE up to "data: [DONE]",
 * then a blank line and the end. A client that cancels also cancels gen.
 * @param {(ok: boolean) => void} [finished] called once the stream ends: ok
 *   when it reached "data: [DONE]" with no error event from gen
 */
function sse(body, finished = () => {}) {
    let outcome;
    const result = new Promise((resolve) => {
        outcome = resolve;
    });
    // Bytes not yet sent: "data: [DONE]" may start in them
    let pending = new Uint8Array(0);
    // gen ends a failed stream with an error event; lines are checked whole
    const decoder = new TextDecoder();
    let line = "";
    let failed = false;
    let done = false;
    const settle = (ok) => {
        if (!done) {
            finished(ok);
            outcome(ok);
        }
        done = true;
    };
    const cut = new TransformStream({
        transform(chunk, controller) {
            const lines = (
                line + decoder.decode(chunk, { stream: true })
            ).split("\n");
            line = lines.pop();
            failed ||= lines.some((text) => text.startsWith('data: {"error"'));
            const bytes = new Uint8Array(pending.byteLength + chunk.byteLength);
            bytes.set(pending);
            bytes.set(chunk, pending.byteLength);
            const at = indexOf(bytes, SSE_DONE);
            if (at !== -1) {
                const end = at + SSE_DONE.byteLength;
                const last = new Uint8Array(end + 2);
                last.set(bytes.subarray(0, end));
                last.set([10, 10], end);
                controller.enqueue(last);
                settle(!failed);
                return controller.terminate();
            }
            const keep = Math.min(bytes.byteLength, SSE_DONE.byteLength - 1);
            if (bytes.byteLength > keep) {
                controller.enqueue(bytes.slice(0, bytes.byteLength - keep));
            }
            pending = bytes.slice(bytes.byteLength - keep);
        },
        flush(controller) {
            if (pending.byteLength) controller.enqueue(pending);
            settle(false);
        },
    });
    body.pipeTo(cut.writable).catch(() => settle(false));
    // A client that leaves cancels this side, which the pipe above does not
    // report in workerd: a reply cut short is not a reply
    const reader = cut.readable.getReader();
    const readable = new ReadableStream({
        async pull(controller) {
            const { done: over, value } = await reader.read();
            if (over) controller.close();
            else controller.enqueue(value);
        },
        cancel(reason) {
            settle(false);
            return reader.cancel(reason);
        },
    });
    const response = new Response(readable, {
        headers: {
            ...CORS,
            "X-Powered-By": "Express",
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
        },
    });
    streamResults.set(response, result);
    return response;
}

/**
 * A stream's result, known at its end: true when it reached "data: [DONE]"
 * with no error event. index.js stores only streams that succeeded.
 * @type {WeakMap<Response, Promise<boolean>>}
 */
export const streamResults = new WeakMap();

function indexOf(bytes, pattern) {
    for (let i = 0; i + pattern.byteLength <= bytes.byteLength; i++) {
        let j = 0;
        while (j < pattern.byteLength && bytes[i + j] === pattern[j]) j++;
        if (j === pattern.byteLength) return i;
    }
    return -1;
}
