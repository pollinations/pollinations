import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "./google-search-console-to-tinybird.mjs";
import { fetchWithTimeout, readBoundedText } from "./http-utils.mjs";

test("fetchWithTimeout attaches an AbortSignal by default", async () => {
    let seenSignal;
    await fetchWithTimeout(
        "https://example.test",
        { method: "GET" },
        {
            fetchImpl: async (_url, init) => {
                seenSignal = init.signal;
                return new Response("ok", { status: 200 });
            },
            timeoutMs: 1234,
        },
    );
    assert.ok(seenSignal instanceof AbortSignal);
});

test("readBoundedText cancels oversized streams before buffering", async () => {
    let chunks = 0;
    let cancelled = false;
    const stream = new ReadableStream({
        pull(controller) {
            if (chunks >= 20) {
                controller.close();
                return;
            }
            chunks++;
            controller.enqueue(new Uint8Array(1024));
        },
        cancel() {
            cancelled = true;
        },
    });
    const res = new Response(stream, { status: 200 });
    await assert.rejects(
        readBoundedText(res, 4096),
        /Response exceeded 4096 bytes/,
    );
    assert.equal(cancelled, true);
    assert.ok(chunks <= 6);
});

test("google-search-console report enforces maxPages bound", async () => {
    let calls = 0;
    await assert.rejects(
        report(
            "2026-12-10",
            { dimensions: ["query"] },
            {
                rowLimit: 2,
                maxPages: 3,
                fetchPage: async () => {
                    calls++;
                    return {
                        body: "{}",
                        rows: [{ keys: ["a"] }, { keys: ["b"] }],
                    };
                },
            },
        ),
        /exceeded 3 pages/,
    );
    assert.equal(calls, 3);
});
