import { getPublicOrigin } from "@shared/public-origin.ts";
import { Hono } from "hono";
import { openAPIRouteHandler } from "hono-openapi";
import type { Env } from "../env.ts";

export const createDocsRoutes = (apiRouter: Hono<Env>) => {
    // hono-openapi's openAPIRouteHandler memoizes the generated spec in a
    // closure variable. Constructing it inside the request callback would
    // re-run the full router walk + JSON-schema conversion on every request,
    // letting an unauthenticated caller regenerate the whole Account API
    // schema per hit on GET /api/docs/open-api/generate-schema. Hoisted once
    // here, the first request builds the spec and the rest reuse it.
    const schemaHandler = openAPIRouteHandler(apiRouter, {
        documentation: {
            info: {
                title: "Pollinations Account API",
                version: "0.3.0",
            },
        },
    });

    return new Hono<Env>()
        .get("/", (c) => {
            const reqUrl = new URL(c.req.url);
            const url = new URL(getPublicOrigin(c));
            url.protocol = "https:";
            url.hostname = url.hostname.replace(/(^|\.)enter\./, "$1gen.");
            url.pathname = "/docs";
            url.search = reqUrl.search;
            return c.redirect(url.toString(), 301);
        })
        .get("/open-api/generate-schema", async (c, next) => {
            // The spec is static per deployment; let the edge cache the
            // response so repeat hits don't even re-serialize it.
            c.header("Cache-Control", "public, max-age=3600");
            return await schemaHandler(c, next);
        });
};
