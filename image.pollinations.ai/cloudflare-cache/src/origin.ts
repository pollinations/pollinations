import type { Context, MiddlewareHandler } from "hono";
import { callerHeaders } from "../../../shared/gen-caller.js";
import { slotKey, takeSlot } from "../../../shared/ip-slot.js";
import {
    explainFreeLimit,
    failure,
    genAnswer,
    REFUSED,
    withScreen,
} from "../../../shared/messages.js";
import type { CardKind } from "./cards.ts";
import { type ImageParams, ImageParamsSchema, MODELS } from "./params.ts";
import { validatePrompt } from "./prompt-validation.ts";

// The legacy image API that ran on the OVH VM (image.pollinations.ai/src on
// master: index.ts, createAndReturnImages.ts, feedListeners.ts, weftX402.ts
// and the shared ipQueue.js), answered in the Worker: same routes but the
// public feed, parameters, gen request and responses. Generation goes to gen
// through the GEN service binding, billed to the GEN_API_KEY bridge key.

const GEN_ORIGIN = "https://gen.pollinations.ai";
const FREE_INTERVAL_MS = 45_000;
// Gen is asked for at least one megapixel, then resized to the asked size
const TARGET_PIXEL_COUNT = 1024 * 1024;
const BLOCKED_MODELS = ["nanobanana", "kontext", "gptimage", "seedream"];
// setCORSHeaders, on every VM response. The cache Worker's cors() sets its
// own Access-Control-Expose-Headers over the VM's.
export const VM_CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
        "Content-Type, X-PAYMENT, Payment-Signature",
};
const NO_STORE = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
};
const CROSSDOMAIN = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE cross-domain-policy SYSTEM "http://www.macromedia.com/xml/dtds/cross-domain-policy.dtd">
<cross-domain-policy>
  <allow-access-from domain="*" secure="false"/>
</cross-domain-policy>`;
const TRACKING_DATA = {
    actualModel: "sana",
    usage: { completionImageTokens: 1, totalTokenCount: 1 },
};

type Env = Cloudflare.Env & Record<string, any>;
type Step = { step: string; timestamp: number };
type Job = {
    request: Request;
    env: Env;
    ctx: ExecutionContext;
    url: URL;
    route: string;
    originalPrompt: string | number;
    safeParams: ImageParams;
    referrer?: string;
    requestId: string;
    timing: Step[];
};

// One JSON line per adapter failure, without URL, prompt, IP or headers
export const logFailure = (route: string, details: object) =>
    console.error(JSON.stringify({ adapter: "image", route, ...details }));

/**
 * A body without Content-Length, as clients got every response node:http
 * wrote with writeHead() first, and the VM's HTML pages
 */
const chunked = (body: string | Uint8Array) =>
    new ReadableStream({
        start(controller) {
            controller.enqueue(
                typeof body === "string"
                    ? new TextEncoder().encode(body)
                    : body,
            );
            controller.close();
        },
    });

const vmResponse = (
    body: string | Uint8Array,
    status: number,
    headers: Record<string, string>,
) =>
    new Response(chunked(body), {
        status,
        headers: { ...VM_CORS, ...headers },
    });

const HTML_ESCAPES = {
    '"': "&quot;",
    "&": "&amp;",
    "'": "&#39;",
    "<": "&lt;",
    ">": "&gt;",
};

/**
 * Express's finalhandler page (1.3.1, NODE_ENV=production), with the VM's
 * CORS and Express's X-Powered-By
 */
export function expressPage(status: number, message: string) {
    const text = message.replace(/["&'<>]/g, (char) => HTML_ESCAPES[char]);
    const body = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>${text}</pre>\n</body>\n</html>\n`;
    return vmResponse(body, status, {
        "X-Powered-By": "Express",
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Content-Type": "text/html; charset=utf-8",
    });
}

// encodeurl 2.0.0, which finalhandler applies to the path it shows
const encodeUrl = (url: string) =>
    url.replace(
        /(?:[^\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]|%(?:[^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|$))+/g,
        encodeURI,
    );

/** preMiddleware's 404 for paths outside /prompt, and now /feed */
function notFound(pathname: string) {
    // Node's url.parse escaped these, which a Worker's URL keeps
    const path = pathname.replace(/'/g, "%27").replace(/\|/g, "%7C");
    const body = {
        error: "Not Found",
        message: "The requested endpoint was not found",
        path,
    };
    return vmResponse(JSON.stringify(body), 404, {
        "Content-Type": "application/json",
    });
}

/**
 * The VM's fixed routes: crossdomain.xml, /models, /about and /register.
 * Other paths the cache Worker passes unchanged get preMiddleware's 404.
 */
export function utility(method: string, pathname: string) {
    if (pathname === "/robots.txt") {
        // API host, not a website: only the root redirect may be crawled
        return new Response("User-agent: *\nAllow: /$\nDisallow: /\n", {
            headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
    }
    if (pathname === "/crossdomain.xml") {
        return vmResponse(CROSSDOMAIN, 200, {
            "Content-Type": "application/xml",
        });
    }
    if (pathname === "/models") {
        const names = Object.entries(MODELS)
            .filter(([, config]) => config.tier !== "nectar")
            .map(([name]) => name);
        return vmResponse(JSON.stringify(names), 200, NO_STORE);
    }
    if (pathname === "/about") {
        const details = Object.entries(MODELS).map(([name, config]) => ({
            name,
            tier: config.tier || "seed",
            enhance: config.enhance || false,
            maxSideLength: config.maxSideLength,
        }));
        return vmResponse(JSON.stringify(details), 200, NO_STORE);
    }
    if (pathname === "/register") {
        // GPU servers register with gen now: none are listed, none are taken
        const [status, body] =
            method === "GET"
                ? [200, []]
                : method === "POST"
                  ? [403, { success: false, message: "Unauthorized" }]
                  : [200, { success: false, message: "Method not allowed" }];
        // res.end() without writeHead: with Content-Length
        return new Response(JSON.stringify(body), {
            status,
            headers: { ...VM_CORS, ...NO_STORE },
        });
    }
    // The acme challenge too: TLS ends at Cloudflare
    return notFound(pathname);
}

/** urldecode 1.0.1: decodeURIComponent, or the number -1 for a malformed % */
function urldecode(text: string): string | number {
    try {
        return decodeURIComponent(text);
    } catch {
        return -1;
    }
}

/** A path the Worker has no other answer for generates as /prompt{path} */
export const promptPath = (pathname: string) =>
    pathname.startsWith("/prompt") || pathname.startsWith("/delete")
        ? pathname
        : `/prompt${pathname}`;

/** The prompt a /prompt path generates, or -1 if it is malformed */
const promptOf = (pathname: string) =>
    urldecode(pathname.split("/prompt/")[1] || "random_prompt");

/** Removes control characters, keeping every other character */
const sanitizeString = (text: string) =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the VM's rule
    text && text.replace(/[\u0000-\u001F\u007F-\u009F]/g, "");

/** url.parse(url, true).query: a repeated key becomes an array */
function queryOf(url: URL) {
    const query = Object.create(null);
    for (const [key, value] of url.searchParams) {
        query[key] = key in query ? [].concat(query[key], value) : value;
    }
    return query;
}

const weftEnabled = (env: Env) =>
    Boolean(
        env.WEFT_SELLER_API_KEY &&
            env.WEFT_PAY_TO &&
            env.WEFT_NETWORK &&
            env.WEFT_FACILITATOR_URL,
    );

const step = (name: string): Step => ({ step: name, timestamp: Date.now() });
const relative = (timing: Step[]) =>
    timing.map((info) => ({
        ...info,
        timestamp: info.timestamp - timing[0].timestamp,
    }));

/** An <img> asks for an image; a browser opening the link asks for a page */
const wantsImage = (request: Request) => {
    const accept = request.headers.get("accept") ?? "";
    return accept.includes("image/") && !accept.includes("text/html");
};

/**
 * The answer for an <img>: its status and headers, with the image card at the
 * requested size in place of the JSON
 */
async function withCard(
    answer: Response,
    kind: CardKind,
    job: Pick<Job, "request" | "safeParams">,
) {
    if (!wantsImage(job.request)) return answer;
    const { card } = await import("./cards.ts");
    const headers = new Headers(answer.headers);
    headers.set("Content-Type", "image/jpeg");
    headers.set("Cache-Control", "no-store");
    headers.delete("Content-Length");
    const { width, height } = job.safeParams;
    return new Response(card(kind, width, height), {
        status: answer.status,
        headers,
    });
}

/**
 * Refuses a prompt that is malformed or that the rules do not allow, before
 * the cache so that no stored image of it is served either.
 */
export const checkPrompt: MiddlewareHandler = async (c, next) => {
    const request = c.req.raw;
    const url = new URL(request.url);
    const prompt = promptOf(promptPath(url.pathname));
    let answer: ReturnType<typeof genAnswer>;
    let kind: CardKind = "refused";
    if (typeof prompt !== "string") {
        answer = genAnswer(400, REFUSED.malformed, {}, "image");
    } else {
        try {
            if (validatePrompt(prompt, c.env.IMAGE_PROMPT_RULES)) return next();
            answer = genAnswer(400, REFUSED.prompt, {}, "image");
            // A count only: the prompt is never recorded
            c.env.PROMPT_METRICS?.writeDataPoint({
                indexes: ["prompt_refused"],
            });
        } catch (error) {
            logFailure("*", { error: "prompt_rules", type: error.name });
            answer = failure(503, "image");
            kind = "busy";
        }
    }
    // The card needs only a size: the default one if the URL's does not parse
    const size = ImageParamsSchema.safeParse({
        width: url.searchParams.get("width") ?? undefined,
        height: url.searchParams.get("height") ?? undefined,
    });
    const { status, body, headers } = answer;
    const response = await withCard(
        vmResponse(body, status, { ...headers, "Cache-Control": "no-store" }),
        kind,
        { request, safeParams: size.data ?? ImageParamsSchema.parse({}) },
    );
    return withScreen(request, response, "image");
};

/** The VM's error JSON; timingInfo holds the steps this request reached */
function errorJson(job: Job, error: Error & { status?: number }) {
    const status = error.status || 500;
    const errorType =
        status === 429 ? "Too Many Requests" : "Internal Server Error";
    const body = {
        error: errorType,
        message: error.message,
        debug: null,
        timingInfo: relative(job.timing),
        requestId: job.requestId,
        requestParameters: {
            prompt: job.originalPrompt,
            ...job.safeParams,
            referrer: job.referrer,
        },
        queueInfo: null,
    };
    return vmResponse(JSON.stringify(body), status, {
        "Content-Type": "application/json",
        "X-Error-Type": errorType,
    });
}

/**
 * checkCacheAndGenerate for a path under /prompt: parameters, blocked models,
 * the free limit, then a free generation or the paywall. `url` is the VM's
 * request URL, after the cache Worker's /prompt rewrite.
 */
export async function generate(c: Context, url: URL, route: string) {
    const request = c.req.raw;
    const { pathname } = url;
    if (!pathname.startsWith("/prompt")) return notFound(pathname);
    const job: Job = {
        request,
        env: c.env,
        ctx: c.executionCtx,
        url,
        route,
        originalPrompt: promptOf(pathname),
        // A side over 2^53 throws here, outside the VM's try: that crashed
        // the process; here the Worker answers its 500
        safeParams: ImageParamsSchema.parse(queryOf(url)),
        referrer:
            request.headers.get("referer") ||
            request.headers.get("origin") ||
            undefined,
        requestId: Math.random().toString(36).substring(7),
        timing: [],
    };
    // The VM's in-memory cache key called replaceAll on the decoded prompt
    if (typeof job.originalPrompt !== "string") {
        return errorJson(
            job,
            new TypeError("prompt.replaceAll is not a function"),
        );
    }
    job.timing.push(step("Request received and queued."));
    const { model } = job.safeParams;
    if (BLOCKED_MODELS.includes(model)) {
        const { status, body, headers } = genAnswer(
            403,
            REFUSED.enterOnly(model),
            {},
            "image",
        );
        return withCard(vmResponse(body, status, headers), "enter", job);
    }

    const { env, ctx } = job;
    // A generation runs to its end even if the client leaves, as on the VM
    const background = (response: Promise<Response>) => {
        ctx.waitUntil(response);
        return response;
    };
    const ip = slotKey(request.headers.get("cf-connecting-ip") || "unknown");
    let slot: Awaited<ReturnType<typeof takeSlot>>;
    try {
        // Without the paywall a request waits for the next slot, as on the VM
        slot = await takeSlot(
            env.IP_SLOT,
            ip,
            FREE_INTERVAL_MS,
            !weftEnabled(env),
        );
    } catch (error) {
        logFailure(route, { error: "ip_slot", type: error.name });
        const { status, body, headers } = failure(503, "image");
        return withCard(vmResponse(body, status, headers), "busy", job);
    }

    if (slot.action === "full") {
        const { status, body, headers } = genAnswer(
            429,
            REFUSED.imageBusy,
            {},
            "image",
        );
        return withCard(vmResponse(body, status, headers), "running", job);
    }
    if (slot.action === "pay") {
        // The paywall covers GET only.
        if (request.method === "HEAD") {
            const wait = Math.max(
                1,
                Math.ceil((slot.until - Date.now()) / 1000),
            );
            return new Response(null, {
                status: 429,
                headers: {
                    ...VM_CORS,
                    "Cache-Control": "no-store",
                    "Retry-After": String(wait),
                },
            });
        }
        // requireImagePayment ran checkCacheAndGenerate again for a paid
        // request, outside the free limit
        const unpaid = () =>
            background(
                generateImage(
                    { ...job, timing: [step("Request received and queued.")] },
                    () => {},
                ),
            );
        // Its Express route was GET only: other methods got the router's 404
        if (request.method !== "GET") {
            return expressPage(
                404,
                `Cannot ${request.method} ${encodeUrl(pathname)}`,
            );
        }
        const { pay } = await import("./pay.ts");
        const answer = explainFreeLimit(
            request,
            await pay(request, pathname, env, ctx, unpaid),
            "image",
            FREE_INTERVAL_MS,
            slot.until,
        );
        // The free limit's 402 with its message: a paying client's 402 is the
        // payment's own answer
        const paying =
            request.headers.has("payment-signature") ||
            request.headers.has("x-payment");
        return answer.status === 402 && !paying
            ? withCard(answer, "limit", job)
            : answer;
    }

    // go or wait: free the IP when the generation ends, even if the client
    // disconnects, as the VM's queue did
    let ended: () => void;
    const release = new Promise<void>((resolve) => {
        ended = resolve;
    }).then(() => env.IP_SLOT.getByName(ip).release(slot));
    ctx.waitUntil(
        release.catch((error) =>
            logFailure(route, { error: "ip_slot_release", type: error.name }),
        ),
    );
    return background(
        (async () => {
            if (slot.waitMs > 0) {
                await new Promise((resolve) =>
                    setTimeout(resolve, slot.waitMs),
                );
            }
            return generateImage(job, ended);
        })(),
    );
}

/**
 * callGenSana's request: the prompt and seed as given, the size scaled up to
 * at least a megapixel. gen records the caller from `caller`.
 */
async function callGenSana(
    env: Env,
    prompt: string,
    params: ImageParams,
    caller: Record<string, string>,
) {
    const { width, height, seed, safe } = params;
    let [scaledWidth, scaledHeight] = [width, height];
    if (width * height < TARGET_PIXEL_COUNT) {
        const factor = Math.sqrt(TARGET_PIXEL_COUNT / (width * height));
        scaledWidth = Math.round(width * factor);
        scaledHeight = Math.round(height * factor);
    }
    const url = new URL(`/image/${encodeURIComponent(prompt)}`, GEN_ORIGIN);
    url.searchParams.set("model", "sana");
    url.searchParams.set("width", String(scaledWidth));
    url.searchParams.set("height", String(scaledHeight));
    url.searchParams.set("seed", String(seed));
    url.searchParams.set("safe", String(safe));
    url.searchParams.set("private", "true");
    const response = await env.GEN.fetch(url, {
        headers: {
            ...caller,
            Accept: "image/jpeg",
            Authorization: `Bearer ${env.GEN_API_KEY}`,
        },
    });
    if (!response.ok) {
        const genBody = await response.text();
        throw Object.assign(
            new Error(
                `Gen Sana request failed with ${response.status}: ${genBody.slice(0, 500)}`,
            ),
            { genStatus: response.status, genBody },
        );
    }
    const image = new Uint8Array(await response.arrayBuffer());
    if (image.byteLength === 0) {
        throw new Error("Gen Sana returned an empty image");
    }
    return image;
}

/**
 * The queue job (imageGen and createAndReturnImageCached): gen, the branded
 * JPEG, then the response. Never throws; calls ended() once the job is done.
 */
async function generateImage(job: Job, ended: () => void) {
    const { env, safeParams, timing } = job;
    try {
        timing.push(step("Start generating job"));
        timing.push(step("Start processing"));
        timing.push(step("Start prompt normalization and translation"));
        const prompt = sanitizeString(job.originalPrompt as string);
        timing.push(step("End prompt normalization and translation"));
        const { searchParams } = job.url;
        const referrer =
            searchParams.get("referrer") ||
            searchParams.get("referer") ||
            job.referrer;
        const image = await callGenSana(
            env,
            prompt,
            safeParams,
            callerHeaders(job.request, referrer),
        );
        // Loaded here so that cold starts serving cache hits skip photon
        const { brand } = await import("./brand.ts");
        const jpeg = brand(image, safeParams.width, safeParams.height, {
            prompt,
            originalPrompt: job.originalPrompt,
            ...safeParams,
            isMature: false,
            isChild: false,
            trackingData: TRACKING_DATA,
        });
        return imageResponse(job.originalPrompt as string, jpeg);
    } catch (error) {
        logFailure(
            job.route,
            error.genStatus
                ? { error: "gen", status: error.genStatus }
                : { error: "exception", type: error.name },
        );
        // Answered as gen answers its own failures, or with gen's own
        // refusal of a request the caller can fix
        const { status, body, headers } = failure(error.genStatus, "image") ?? {
            status: error.genStatus,
            body: error.genBody,
            headers: { "Content-Type": "application/json; charset=utf-8" },
        };
        const kind =
            status === 503 ? "busy" : status >= 500 ? "error" : "refused";
        return await withCard(vmResponse(body, status, headers), kind, job);
    } finally {
        ended();
    }
}

/** The success headers, Content-Disposition from the prompt */
function imageResponse(originalPrompt: string, jpeg: Uint8Array) {
    const base = originalPrompt
        .slice(0, 100)
        .replace(/[^a-z0-9\s-]/gi, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .toLowerCase();
    return vmResponse(jpeg, 200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Auth-Status": "unauthenticated",
        "Content-Disposition": `inline; filename="${base || "generated-image"}.jpg"`,
        "X-Auth-Result": "NONE",
        "x-model-used": "sana",
        "x-usage-completion-image-tokens": "1",
        "x-usage-total-tokens": "1",
    });
}
