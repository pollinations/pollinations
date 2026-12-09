import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { withScreen } from "../../../shared/messages.js";
import { ATTRIBUTION_HEADERS, addAttributionHeaders } from "./attribution.ts";
import type { Env } from "./env";
import { exactCache } from "./middleware/exact-cache";
import { turnstileVerification } from "./middleware/turnstile.ts";
import { generate, logFailure, utility } from "./origin.ts";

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

// cache image requests; misses are generated here
app.all("/prompt/:prompt", turnstileVerification, exactCache, async (c) => {
    const url = new URL(c.req.url);
    const response = await generateOr500(c, url, "/prompt/:prompt");
    response.headers.set("X-Cache", "MISS");
    return response;
});

// answer known utility endpoints; every other path generates as /prompt{path}
app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const pathname = url.pathname;

    // A person (or search engine) opening the bare host gets the website,
    // not an image of an empty prompt. <img> and scripts don't accept HTML.
    if (
        pathname === "/" &&
        ["GET", "HEAD"].includes(c.req.method) &&
        (c.req.header("accept") ?? "").includes("text/html")
    ) {
        c.header("Vary", "Accept");
        return c.redirect("https://pollinations.ai/", 301);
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
        "/robots.txt",
        "/crossdomain.xml",
        "/.well-known",
    ];
    const isUtility = utilityPaths.some(
        (p) => pathname === p || pathname.startsWith(p + "/"),
    );

    if (isUtility) return utility(c.req.method, pathname);

    // Everything else gets rewritten to /prompt/
    if (!pathname.startsWith("/prompt") && !pathname.startsWith("/delete")) {
        url.pathname = `/prompt${pathname}`;
    }
    return generateOr500(c, url, "*");
});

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
