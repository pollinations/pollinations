import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";

const key = process.env.STAGING_SMOKE_API_KEY;
assert.ok(key?.startsWith("sk_"), "Missing staging smoke key");
const model = "openai/gpt-5.4-nano";

async function check(path, body) {
    const response = await fetch(STAGING_WORKERS.gen + path, {
        method: body ? "POST" : "GET",
        headers: {
            Authorization: `Bearer ${key}`,
            ...(body && { "Content-Type": "application/json" }),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30000),
    });
    console.log(response.status, path);
    assert.equal(response.status, 200, path);
    return response.json();
}

const info = await check("/account/key");
assert.ok(info.valid && info.userId);
assert.deepEqual(info.permissions.models, [model]);
assert.ok(!info.permissions.account?.length);
const { data } = await check("/v1/models");
assert.ok(data.some(({ id }) => id === model));
const { choices } = await check("/v1/chat/completions", {
    model,
    messages: [{ role: "user", content: `Reply OK. Test ID ${randomUUID()}` }],
    max_completion_tokens: 64,
    reasoning_effort: "none",
});
assert.ok(choices?.[0]?.message?.content?.trim(), "No generated text");
