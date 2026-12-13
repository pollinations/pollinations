import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Hono } from "hono";

/**
 * Extracts string literals from the `PUBLIC_D1_ROUTES = [...]` declaration
 * in `enter.pollinations.ai/src/index.ts` so the test exercises the exact
 * live prefix list without requiring full Worker D1/Better-Auth bindings.
 */
function loadPublicD1Routes(): string[] {
    const source = readFileSync(
        new URL("../src/index.ts", import.meta.url),
        "utf8",
    );
    const match = source.match(
        /const PUBLIC_D1_ROUTES\s*=\s*\[([\s\S]*?)\];/,
    );
    assert.ok(match, "PUBLIC_D1_ROUTES declaration must exist in src/index.ts");
    return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

test("PUBLIC_D1_ROUTES gates /api/analytics/page-view and /api/analytics/website-page-view", async () => {
    const publicD1Routes = loadPublicD1Routes();

    let ipLimitChecks = 0;
    let routeLimitChecks = 0;
    let tinybirdIngests = 0;

    const app = new Hono();
    app.use("/api/*", async (c, next) => {
        const route = publicD1Routes.find((prefix) =>
            c.req.path.startsWith(prefix),
        );
        if (route) {
            const ip = c.req.header("cf-connecting-ip");
            if (ip) {
                ipLimitChecks += 1;
                if (ipLimitChecks > 2) {
                    return c.text("Too Many Requests", 429);
                }
            }
            routeLimitChecks += 1;
        }
        await next();
    });
    app.post("/api/analytics/page-view", (c) => {
        tinybirdIngests += 1;
        return c.body(null, 204);
    });
    app.post("/api/analytics/website-page-view", (c) => {
        tinybirdIngests += 1;
        return c.body(null, 204);
    });

    const paths = [
        "/api/analytics/page-view?page=/",
        "/api/analytics/website-page-view?page=/",
        "/api/analytics/page-view?page=/pricing",
        "/api/analytics/website-page-view?page=/docs",
    ];
    const statuses: number[] = [];
    for (const path of paths) {
        const res = await app.fetch(
            new Request(`https://enter.pollinations.ai${path}`, {
                method: "POST",
                headers: {
                    Origin: "https://enter.pollinations.ai",
                    "cf-connecting-ip": "203.0.113.10",
                },
            }),
        );
        statuses.push(res.status);
    }

    assert.deepEqual(
        statuses,
        [204, 204, 429, 429],
        "unauthenticated /api/analytics/* requests must be throttled after IP limit",
    );
    assert.equal(ipLimitChecks, 4);
    assert.equal(routeLimitChecks, 2);
    assert.equal(
        tinybirdIngests,
        2,
        "throttled analytics requests must not reach Tinybird ingest",
    );
});
