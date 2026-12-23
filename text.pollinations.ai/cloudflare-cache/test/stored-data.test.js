import { env } from "cloudflare:test";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { call, storedAt } from "./helpers.js";

test("a cache miss stores only the response, without the request URL", async () => {
    await call("/a%20private%20prompt?token=secret");
    // The token is not part of the cache key
    const { customMetadata } = await storedAt("/a%20private%20prompt");

    assert.equal(customMetadata.originalUrl, undefined);
    assert.equal(customMetadata.hasRequestBody, undefined);
    assert.equal(customMetadata.status, "200");
});

test("an error stored by an older version is a miss, replaced by the answer", async () => {
    const path = "/stored%20error";
    await call(path);
    const { key } = await storedAt(path);
    await env.TEXT_BUCKET.put(key, '{"error":"Invalid model"}', {
        customMetadata: { status: "400" },
    });

    const retry = await call(path);
    assert.equal(retry.response.status, 200);
    assert.notEqual(retry.response.headers.get("x-cache"), "HIT");
    assert.equal((await storedAt(path)).customMetadata.status, "200");
});

test("only body reads renew an aged entry, and 30-day-old entries miss", async () => {
    const path = "/cache%20retention";
    const initial = await call(path);
    const original = await storedAt(path);
    const day = 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now");
    try {
        await clock.withImplementation(
            () => original.uploaded.getTime() + 15 * day,
            async () => {
                const head = await call(path, { method: "HEAD" });
                assert.equal(head.response.headers.get("x-cache"), "HIT");
                assert.equal(head.text, "");
                assert.equal((await storedAt(path)).version, original.version);

                const hit = await call(path);
                assert.equal(hit.response.headers.get("x-cache"), "HIT");
                assert.equal(hit.text, initial.text);
            },
        );
        const renewed = await storedAt(path);
        assert.notEqual(renewed.version, original.version);
        assert.deepEqual(renewed.customMetadata, original.customMetadata);

        await clock.withImplementation(
            () => renewed.uploaded.getTime() + 30 * day,
            async () => {
                const miss = await call(path);
                assert.equal(miss.response.status, 200);
                assert.equal(miss.response.headers.get("x-cache"), null);
            },
        );
    } finally {
        clock.mockRestore();
    }
});
