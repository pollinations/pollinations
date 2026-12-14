import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { fetchEgress, isAllowedEgressUrl } from "./egress.ts";

test("wrangler.jsonc enables global_fetch_strictly_public", () => {
    const config = readFileSync(
        new URL("../wrangler.jsonc", import.meta.url),
        "utf8",
    );
    assert.match(config, /"global_fetch_strictly_public"/);
});

test("isAllowedEgressUrl blocks loopback, metadata, RFC1918, credentialed, and internal TLD URLs", () => {
    const blocked = [
        "http://127.0.0.1/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal",
        "http://[::1]/",
        "http://localhost:8787/",
        "https://user:pass@public.site/",
        "https://service.internal/api",
        "https://singlelabel/api",
    ];
    for (const url of blocked) {
        assert.equal(isAllowedEgressUrl(url), null, `expected blocked: ${url}`);
    }
    assert.ok(
        isAllowedEgressUrl(
            "https://api.github.com/repos/pollinations/pollinations",
        ),
    );
});

test("fetchEgress blocks private URLs without invoking fetchImpl", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
        calls += 1;
        return new Response("unexpected");
    };
    const res = await fetchEgress(
        new Request("http://169.254.169.254/latest/meta-data/"),
        mockFetch,
    );
    assert.equal(res.status, 403);
    assert.equal(calls, 0);
});

test("fetchEgress validates redirects manually, cancels bodies, and blocks private targets", async () => {
    let calls = 0;
    let cancelled = false;
    const mockFetch: typeof fetch = async (input) => {
        calls += 1;
        const req = input as Request;
        assert.equal(req.redirect, "manual");
        assert.ok(req.signal instanceof AbortSignal);
        return {
            status: 302,
            headers: new Headers({
                location: "http://169.254.169.254/latest/meta-data/",
            }),
            body: {
                async cancel() {
                    cancelled = true;
                },
            },
        } as unknown as Response;
    };
    const res = await fetchEgress(
        new Request("https://public.site/start"),
        mockFetch,
    );
    assert.equal(res.status, 403);
    assert.equal(calls, 1);
    assert.equal(cancelled, true);
});

test("fetchEgress strips Authorization on cross-origin public redirect and follows safely", async () => {
    const seenAuth: Array<string | null> = [];
    const mockFetch: typeof fetch = async (input) => {
        const req = input as Request;
        seenAuth.push(req.headers.get("authorization"));
        if (req.url === "https://public.site/start") {
            return new Response(null, {
                status: 302,
                headers: { location: "https://cdn.other.site/file.txt" },
            });
        }
        return new Response("ok", { status: 200 });
    };
    const res = await fetchEgress(
        new Request("https://public.site/start", {
            headers: { authorization: "Bearer secret" },
        }),
        mockFetch,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(seenAuth, ["Bearer secret", null]);
});
