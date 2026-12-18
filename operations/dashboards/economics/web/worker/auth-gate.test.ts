import { describe, expect, it, vi } from "vitest";
import app, { normalizeRequestPath } from "./index.ts";

function makeEnv(assetFetch: typeof fetch) {
    return {
        POLLINATIONS_OAUTH_CLIENT_ID: "pk_test_client",
        POLLINATIONS_AUTH_SESSION_SECRET:
            "secret-at-least-32-characters-long-for-hmac",
        TINYBIRD_INGEST_URL: "https://api.tinybird.co",
        TINYBIRD_ECONOMICS_READ_TOKEN: "tb_read_tok",
        TINYBIRD_POLLEN_PIPE: "economics_pollen_usage_api",
        ASSETS: { fetch: assetFetch },
    };
}

describe("economics worker path normalization and auth gate", () => {
    it("blocks unauthenticated encoded, double-slash, uppercase, and dot-segment /private/* paths", async () => {
        const assetFetch = vi.fn(
            async () => new Response("PRIVATE_ASSET", { status: 200 }),
        );
        const env = makeEnv(assetFetch);

        for (const path of [
            "/private/provider-registry.js",
            "/%70rivate/provider-registry.js",
            "//private/provider-registry.js",
            "/PRIVATE/provider-registry.js",
            "/assets/../%70rivate/provider-registry.js",
            "/%2e/private/provider-registry.js",
            "/%2570rivate/provider-registry.js",
        ]) {
            const res = await app.fetch(
                new Request(`https://economics.pollinations.ai${path}`),
                env as never,
            );
            expect(res.status).toBe(401);
        }
        expect(assetFetch).not.toHaveBeenCalled();
    });

    it("rejects malformed percent-encoding with 400 and still serves public assets", async () => {
        const assetFetch = vi.fn(
            async () => new Response("PUBLIC_INDEX", { status: 200 }),
        );
        const env = makeEnv(assetFetch);

        const bad = await app.fetch(
            new Request("https://economics.pollinations.ai/%E0%A4%A"),
            env as never,
        );
        expect(bad.status).toBe(400);
        expect(assetFetch).not.toHaveBeenCalled();

        const ok = await app.fetch(
            new Request("https://economics.pollinations.ai/assets/app.js"),
            env as never,
        );
        expect(ok.status).toBe(200);
        expect(assetFetch).toHaveBeenCalledOnce();
        expect(normalizeRequestPath("//private\\x")).toBe("/private/x");
    });
});
