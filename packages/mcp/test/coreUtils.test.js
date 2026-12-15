import assert from "node:assert/strict";
import test from "node:test";
import {
    parseApiError,
    readMediaLink,
    requestMedia,
} from "../src/utils/coreUtils.js";

test("parseApiError displays gateway 403 error message with editor link unchanged", () => {
    const errorJson = JSON.stringify({
        error: {
            message:
                "Model 'flux' is not allowed for this API key. Manage key permissions at https://enter.pollinations.ai/edit-key?id=test-key-123",
        },
    });
    const message = parseApiError(403, errorJson);
    assert.equal(
        message,
        "Model 'flux' is not allowed for this API key. Manage key permissions at https://enter.pollinations.ai/edit-key?id=test-key-123",
    );
});

test("parseApiError displays non-permission 403 error message unchanged", () => {
    const errorJson = JSON.stringify({
        error: { message: "Account is banned" },
    });
    const message = parseApiError(403, errorJson);
    assert.equal(message, "Account is banned");
});

test("parseApiError displays staging access restriction 403 message unchanged", () => {
    const errorJson = JSON.stringify({
        error: {
            message: "Access to staging is restricted to allowlisted users",
        },
    });
    const message = parseApiError(403, errorJson);
    assert.equal(
        message,
        "Access to staging is restricted to allowlisted users",
    );
});

test("429 errors preserve the gateway cooldown retry duration", () => {
    const errorJson = JSON.stringify({
        error: "Rate limit exceeded",
        message:
            "Rate limit exceeded. Retry after 37.5s. Use secret keys (sk_*) for unlimited requests.",
        retryAfterSeconds: 37.5,
    });
    const message = parseApiError(429, errorJson);
    assert.equal(
        message,
        "Rate limit exceeded. Retry after 37.5s. Use secret keys (sk_*) for unlimited requests.",
    );
});

test("parseApiError displays gateway 402 error message unchanged", () => {
    const errorJson = JSON.stringify({
        error: {
            message:
                "API key budget too low. This request costs ~$0.0100, but this key has $0.0000. Increase the key budget at https://enter.pollinations.ai/edit-key?id=test-key-123; topping up the wallet does not increase this limit.",
            code: "KEY_BUDGET_EXHAUSTED",
        },
    });
    const message = parseApiError(402, errorJson);
    assert.equal(
        message,
        "API key budget too low. This request costs ~$0.0100, but this key has $0.0000. Increase the key budget at https://enter.pollinations.ai/edit-key?id=test-key-123; topping up the wallet does not increase this limit.",
    );
});

test("parseApiError provides generic fallback when 402 body has no details", () => {
    const message = parseApiError(402, "");
    assert.equal(message, "Check the account balance and key budget.");
});

test("parseApiError provides generic fallback when 403 body has no details", () => {
    const message = parseApiError(403, "");
    assert.equal(
        message,
        "Access forbidden. Your API key may not have permission for this operation.",
    );
});

test("parseApiError keeps a structured error object from throwing", () => {
    const message = parseApiError(
        400,
        JSON.stringify({
            error: { code: "invalid_model", type: "invalid_request_error" },
        }),
    );
    assert.equal(typeof message, "string");
    assert.match(message, /^Bad request: /);
    assert.match(message, /invalid_model/);
});

test("parseApiError returns a string when a 4xx body has no message", () => {
    for (const status of [401, 402, 429]) {
        const message = parseApiError(
            status,
            JSON.stringify({ error: { code: "unauthorized" } }),
        );
        assert.equal(typeof message, "string", `status ${status}`);
        assert.doesNotMatch(message, /\[object Object\]/, `status ${status}`);
    }
});

test("parseApiError displays gateway 404 and 5xx messages unchanged", () => {
    for (const [status, text] of [
        [404, "API key not found"],
        [503, "Unable to verify balance. Please try again shortly."],
    ]) {
        const errorJson = JSON.stringify({ error: { message: text } });
        assert.equal(parseApiError(status, errorJson), text);
    }
});

test("parseApiError keeps the fallback for empty 404 and 5xx responses", () => {
    assert.equal(
        parseApiError(404, ""),
        "Resource not found. The requested endpoint or model may not exist.",
    );
    assert.equal(
        parseApiError(503, ""),
        "Service temporarily unavailable. Please try again in a few moments.",
    );
});

test("parseApiError keeps the generic fallback for an HTML 502 page", () => {
    assert.equal(
        parseApiError(502, "<html><body>Cloudflare Bad Gateway</body></html>"),
        "Service temporarily unavailable. Please try again in a few moments.",
    );
});

test("requestMedia sends Prefer: respond-async and returns the 202 job", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    let seenPrefer;
    globalThis.fetch = async (_url, init) => {
        seenPrefer = init.headers.Prefer;
        return Response.json(
            { id: "abc", status: "pending", status_url: "u" },
            { status: 202 },
        );
    };
    const { job, response } = await requestMedia(
        "https://gen.pollinations.ai/video/x",
        {},
        { http: { authInfo: { token: "sk_test" } } },
        true,
    );
    assert.equal(seenPrefer, "respond-async");
    assert.equal(job.id, "abc");
    assert.equal(response, undefined);
});

test("requestMedia returns a cached 200 as the response, with one request", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        return new Response("media-bytes", {
            headers: {
                "Content-Type": "video/mp4",
                Link: '<https://media.pollinations.ai/abc>; rel="enclosure"',
            },
        });
    };
    const { job, response } = await requestMedia(
        "https://gen.pollinations.ai/video/x",
        {},
        { http: { authInfo: { token: "sk_test" } } },
        true,
    );
    assert.equal(job, undefined);
    assert.deepEqual(await readMediaLink(response), {
        contentType: "video/mp4",
        mediaUrl: "https://media.pollinations.ai/abc",
    });
    assert.equal(calls, 1);
});

test("readMediaLink preserves the stored URL when the body errors", async () => {
    const response = new Response(
        new ReadableStream({
            start(controller) {
                controller.error(new Error("connection lost"));
            },
        }),
        {
            headers: {
                "Content-Type": "video/mp4",
                Link: '<https://media.pollinations.ai/abc>; rel="enclosure"',
            },
        },
    );
    assert.deepEqual(await readMediaLink(response), {
        contentType: "video/mp4",
        mediaUrl: "https://media.pollinations.ai/abc",
    });
});

test("readMediaLink preserves the missing-link error when cancellation fails", async () => {
    const response = new Response(
        new ReadableStream({
            cancel() {
                throw new Error("connection lost");
            },
        }),
    );
    await assert.rejects(
        readMediaLink(response),
        /Media generation returned no public file URL/,
    );
});

test("readMediaLink accepts Link headers with parameters and multiple values", async () => {
    const withParams = new Response(new Uint8Array([1]), {
        headers: {
            "Content-Type": "video/mp4",
            Link: '<https://media.pollinations.ai/abc>; rel="enclosure"; type="video/mp4"',
        },
    });
    assert.equal(
        (await readMediaLink(withParams)).mediaUrl,
        "https://media.pollinations.ai/abc",
    );

    const multiple = new Response(new Uint8Array([1]), {
        headers: {
            "Content-Type": "video/mp4",
            Link: '<https://media.pollinations.ai/abc>; type="video/mp4", <https://media.pollinations.ai/def>; rel="enclosure"',
        },
    });
    assert.equal(
        (await readMediaLink(multiple)).mediaUrl,
        "https://media.pollinations.ai/def",
    );

    const unquoted = new Response(new Uint8Array([1]), {
        headers: {
            "Content-Type": "audio/mpeg",
            Link: "<https://media.pollinations.ai/ghi>; rel=enclosure",
        },
    });
    assert.equal(
        (await readMediaLink(unquoted)).mediaUrl,
        "https://media.pollinations.ai/ghi",
    );
});

test("readMediaLink still rejects responses without an enclosure link", async () => {
    const response = new Response(new Uint8Array([1]), {
        headers: {
            "Content-Type": "image/jpeg",
            Link: '<https://media.pollinations.ai/abc>; rel="next", <https://media.pollinations.ai/def>; type="image/jpeg"',
        },
    });
    await assert.rejects(
        readMediaLink(response),
        /Media generation returned no public file URL/,
    );
});
