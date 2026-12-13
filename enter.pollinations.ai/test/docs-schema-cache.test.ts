import { SELF } from "cloudflare:test";
import { expect, test } from "vitest";
import { createDocsRoutes } from "../src/routes/docs.ts";
import { api } from "../src/api.ts";
import type { Env } from "../src/env.ts";
// The schema generator must not be rebuilt from scratch on every request.
// hono-openapi's openAPIRouteHandler memoizes the generated spec in a closure
// variable — but only if the handler is constructed once at module scope.
// Constructing it inside the route callback (the pattern this test guards
// against) re-runs the full router walk + JSON-schema conversion per request,
// giving an unauthenticated caller per-request CPU amplification on
// GET /api/docs/open-api/generate-schema.

/**
 * Count how many times the docs handler actually regenerates the spec:
 * generateSpecs() iterates api.routes exactly once per call, so each
 * Symbol.iterator read of the routes array is one full spec generation.
 */
function instrumentRouter(apiRouter: typeof api): () => number {
    const realRoutes = apiRouter.routes;
    let walkCount = 0;
    apiRouter.routes = new Proxy(realRoutes, {
        get(target, key, receiver) {
            if (key === Symbol.iterator) walkCount += 1;
            return Reflect.get(target, key, receiver);
        },
    });
    return () => walkCount;
}


/**
 * Minimal env for docs.request(): describeRoute `hide` callbacks in the
 * account routes read c.env.ENVIRONMENT to decide visibility; the workerd
 * pool provides a real env to SELF, but a bare Hono request() does not.
 */
const testEnv = { ENVIRONMENT: "test" } as unknown as Env;

async function requestSchema(docs: ReturnType<typeof createDocsRoutes>) {
    return await docs.request(
        "/open-api/generate-schema",
        { method: "GET" },
        testEnv,
    );
}

test("schema generation is cached across requests (not rebuilt per request)", async () => {
    const docs = createDocsRoutes(api);
    const walks = instrumentRouter(api);
    const requests = 3;

    for (let i = 0; i < requests; i++) {
        const response = await requestSchema(docs);
        expect(response.status).toBe(200);
        const schema = await response.json();
        expect(schema.paths?.["/account/profile"]?.get).toBeDefined();
    }

    // RED on unpatched main: 3 requests → 3 walks (handler constructed inside
    // the request callback defeats hono-openapi's closure cache).
    // GREEN after hoisting: 3 requests → exactly 1 walk.
    expect(walks()).toBe(1);
});

test("cached schema responses are byte-identical across requests", async () => {
    const docs = createDocsRoutes(api);
    const first = await requestSchema(docs);
    const second = await requestSchema(docs);
    expect(await first.text()).toEqual(await second.text());
});

test("generate-schema response sets a public Cache-Control header", async () => {
    const response = await SELF.fetch(
        "https://enter.pollinations.ai/api/docs/open-api/generate-schema",
        { redirect: "manual" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(
        "public, max-age=3600",
    );
});
