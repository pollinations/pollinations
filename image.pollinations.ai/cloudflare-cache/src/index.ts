import { type Context, Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { withScreen } from "../../../shared/messages.js";
import { ATTRIBUTION_HEADERS, addAttributionHeaders } from "./attribution.ts";
import type { Env } from "./env";
import { exactCache } from "./middleware/exact-cache";
import { turnstileVerification } from "./middleware/turnstile.ts";
import {
    checkPrompt,
    generate,
    logFailure,
    promptPath,
    utility,
} from "./origin.ts";

const app = new Hono<Env>();

app.use(
    cors({
        origin: "*",
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["*"],
        exposeHeaders: [
            ...Object.keys(ATTRIBUTION_HEADERS),
            "Payment-Required",
            "Payment-Response",
            // The free limit's and a busy gen's wait, for browser code
            "Retry-After",
        ],
    }),
);

app.use("*", async (c, next) => {
    await next();
    if (c.res.ok) {
        addAttributionHeaders(c.res.headers);
    }
});

const generateCachedImage = async (c: Context<Env>) => {
    const url = c.var.imageUrl ?? new URL(c.req.url);
    const response = await generateOr500(
        c,
        url,
        c.var.imageUrl ? "*" : "/prompt/:prompt",
    );
    response.headers.set("X-Cache", "MISS");
    return response;
};
const cachedImage = [
    turnstileVerification,
    exactCache,
    generateCachedImage,
] as const;
app.all("/prompt/:prompt", checkPrompt, ...cachedImage);

const isRead = (c: Context<Env>) => ["GET", "HEAD"].includes(c.req.method);

// Answers the paths that generate nothing, which need no prompt check
const utilityRoutes: MiddlewareHandler<Env> = async (c, next) => {
    const { pathname } = new URL(c.req.url);
    const read = isRead(c);
    if (read && pathname === "/robots.txt") return utility("GET", pathname);

    // A browser or search engine opening the bare host gets the website, not
    // an image of an empty prompt. Pages list text/html first; <img>, SDKs
    // and scripts don't. Neither answer may be cached across the two.
    if (pathname === "/") {
        const navigate = c.req.header("sec-fetch-mode") === "navigate";
        if (read && pagePreferred(c.req.header("accept"), navigate)) {
            c.header("Cache-Control", "no-store");
            c.header("Vary", "Accept");
            return c.redirect("https://pollinations.ai/", 301);
        }
        return next();
    }

    // Known utility paths keep their path. The public feed is gone: /feed
    // keeps its path for the 404 instead of generating "feed". So does the
    // /favicon.ico browsers ask for, which took the visitor's free image.
    const utilityPaths = [
        "/models",
        "/about",
        "/register",
        "/feed",
        "/favicon.ico",
        "/crossdomain.xml",
        "/.well-known",
    ];
    const isUtility = utilityPaths.some(
        (p) => pathname === p || pathname.startsWith(p + "/"),
    );

    return isUtility ? utility(c.req.method, pathname) : next();
};

// Every other path generates as /prompt{path}
const routeFallback: MiddlewareHandler<Env> = async (c, next) => {
    const url = new URL(c.req.url);
    const { pathname } = url;
    if (pathname === "/") {
        url.pathname = "/prompt/";
        const response = await generateOr500(c, url, "*");
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("Vary", "Accept");
        return response;
    }

    // Everything else gets rewritten to /prompt/
    if (promptPath(pathname) !== pathname) {
        url.pathname = promptPath(pathname);
        // Single-segment image aliases share the existing /prompt cache key.
        if (isRead(c) && /^\/[^/]+$/.test(pathname)) {
            c.set("imageUrl", url);
            return next();
        }
    }
    return generateOr500(c, url, "*");
};
app.all("*", utilityRoutes, checkPrompt, routeFallback, ...cachedImage);

/**
 * Accept lists text/html first, at a q no other media range beats, as page
 * loads send. An image type as preferred as HTML (Java's default Accept) is
 * an image caller unless the browser marks the request as a page load.
 */
function pagePreferred(accept = "", navigate = false) {
    const ranges = accept.split(",").map((range) => {
        const [type, ...params] = range.split(";");
        const q = params.find((p) => p.trim().toLowerCase().startsWith("q="));
        return {
            type: type.trim().toLowerCase(),
            q: q === undefined ? 1 : Number(q.trim().slice(2)),
        };
    });
    const [first] = ranges;
    return (
        first.type === "text/html" &&
        first.q > 0 &&
        ranges.every((range) => range.q <= first.q) &&
        (navigate ||
            !ranges.some(
                (range) =>
                    range.type.startsWith("image/") && range.q === first.q,
            ))
    );
}

/**
 * generate(), with an exception answered as Hono's default error handler
 * would. `url` is the request URL after the /prompt rewrite.
 */
async function generateOr500(c: Context<Env>, url: URL, route: string) {
    let response: Response;
    try {
        response = await generate(c, url, route);
    } catch (error) {
        logFailure(route, { error: "exception", type: error.name });
        response = c.text("Internal Server Error", 500);
    }
    // A browser gets the page of an error in place of its JSON
    return withScreen(c.req.raw, response, "image");
}

// Durable Object classes must be exported by the Worker's main module
export { IpSlot } from "../../../shared/ip-slot.js";

export default app;
