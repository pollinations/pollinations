import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const forcedFallback = process.argv.includes("--fallback");
const cacheCheck = process.argv.includes("--cache");
const model = "moonshotai/kimi-k3.1-pro-highspeed";
const key = process.env.STAGING_SMOKE_API_KEY;
const d1Token = process.env.CLOUDFLARE_API_TOKEN_ISOLATED_STAGING;
assert.ok(key?.startsWith("sk_") && d1Token, "Missing existing staging test credentials");
const hash = createHash("sha256").update(key).digest("base64url");
const stageDatabase = "https://api.cloudflare.com/client/v4/accounts/0f99c64825895fe4f322c34c6c9ca0a8/d1/database/ca0755e9-72ff-4e05-a42e-3d69d4d224ce/query";

async function query(sql, params = []) {
    const response = await fetch(stageDatabase, {
        method: "POST",
        headers: { authorization: `Bearer ${d1Token}`, "content-type": "application/json" },
        body: JSON.stringify({ sql, params }),
        signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    assert.ok(response.ok && result.success, `Isolated D1 query failed (${response.status}, ${result.errors?.[0]?.code})`);
    return result.result[0].results;
}

const [fixture] = await query(
    "SELECT k.permissions,k.quest_pollen_only,k.pollen_balance,u.pack_balance FROM apikey k JOIN user u ON u.id=k.user_id WHERE k.key=? AND k.enabled=1",
    [hash],
);
assert.ok(fixture, "Existing staging smoke key is unavailable");
assert.deepEqual(JSON.parse(fixture.permissions), { models: ["openai/gpt-5.4-nano"] });
assert.equal(fixture.quest_pollen_only, 0);
assert.ok(fixture.pollen_balance >= 0.045 && fixture.pollen_balance <= 0.1, "Staging smoke fixture budget out of range");
assert.ok(fixture.pack_balance >= 0.045, "Staging smoke fixture lacks Paid Pollen");

async function configure(models, questOnly) {
    await query("UPDATE apikey SET permissions=?,quest_pollen_only=? WHERE key=?", [models, questOnly, hash]);
}
async function wallet() {
    const [row] = await query("SELECT u.pack_balance,u.tier_balance FROM apikey k JOIN user u ON u.id=k.user_id WHERE k.key=?", [hash]);
    return row;
}
async function call(path, body) {
    const response = await fetch("https://gen.pollinations.dev" + path, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-request-id": randomUUID() },
        body: JSON.stringify({ model, ...body }),
        redirect: "error",
        signal: AbortSignal.timeout(60000),
    });
    const text = await response.text();
    assert.ok(response.ok, `Staging Gen ${path} returned ${response.status}`);
    const frames = text.startsWith("{")
        ? [JSON.parse(text)]
        : text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]").map(line => JSON.parse(line.slice(6)));
    const terminal = frames.findLast(frame => ["response.completed", "response.incomplete"].includes(frame.type))?.response ??
        frames.findLast(frame => frame.usage);
    return { text, terminal, requestId: response.headers.get("x-request-id"), route: response.headers.get("x-model-used"), cache: response.headers.get("x-cache") };
}
const chatPath = "/v1/chat/completions";
const responsesPath = "/v1/responses";
const prompt = () => `Reply with exactly the word blue. Ignore reference ID ${randomUUID().slice(0, 8)}.`;
const sharedChat = { max_tokens: 256, reasoning_effort: "low" };
const tool = { type: "function", function: { name: "get_color", description: "Return the color blue", parameters: { type: "object", properties: {}, additionalProperties: false } } };
const shape = { type: "json_schema", json_schema: { name: "answer", strict: true, schema: { type: "object", properties: { color: { type: "string" } }, required: ["color"], additionalProperties: false } } };
const cachePrompt = `Synthetic test reference ${randomUUID()}. ` + "This is fixed synthetic context. ".repeat(150) + "Reply with exactly the word blue.";
const cacheBody = { ...sharedChat, messages: [{ role: "user", content: cachePrompt }] };
const cacheTests = [
    ["cache warm", chatPath, cacheBody],
    ["cache hit", chatPath, { ...cacheBody, stream: true, stream_options: { include_usage: true } }],
];
const tests = [
    ["chat", chatPath, { ...sharedChat, messages: [{ role: "user", content: prompt() }] }],
    ["chat stream", chatPath, { ...sharedChat, stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: prompt() }] }],
    ["responses", responsesPath, { input: prompt(), max_output_tokens: 256, reasoning: { effort: "low" } }],
    ["responses stream", responsesPath, { input: prompt(), max_output_tokens: 256, reasoning: { effort: "low" }, stream: true }],
    ["vision", chatPath, { ...sharedChat, messages: [{ role: "user", content: [{ type: "text", text: `Read the prominent words. End with the word blue. Ignore reference ID ${randomUUID().slice(0, 8)}.` }, { type: "image_url", image_url: { url: "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg" } }] }] }],
    ["tool", chatPath, { ...sharedChat, messages: [{ role: "user", content: `Call get_color once. Ignore reference ID ${randomUUID().slice(0, 8)}.` }], tools: [tool], tool_choice: "required" }],
    ["json", chatPath, { ...sharedChat, messages: [{ role: "user", content: `Set color to blue. Ignore reference ID ${randomUUID().slice(0, 8)}.` }], response_format: shape }],
];

try {
    const testPermissions = JSON.stringify({ models: ["openai/gpt-5.4-nano", model] });
    await configure(testPermissions, 0);
    await new Promise(resolve => setTimeout(resolve, 11000));
    for (const [name, path, body] of cacheCheck ? cacheTests : tests) {
        const before = await wallet();
        const result = await call(path, body);
        assert.notEqual(result.cache, "HIT", "Use a fresh staging request for route and billing tests");
        assert.equal(result.route, forcedFallback ? model + ":vercel" : model, "Unexpected serving route");
        if (name === "tool") assert.equal(result.terminal?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name, "get_color");
        else if (name === "json") assert.deepEqual(JSON.parse(result.terminal.choices[0].message.content), { color: "blue" });
        else assert.match(result.text, /blue/i);
        const usage = result.terminal?.usage;
        assert.ok(usage, "Staging response omitted terminal usage");
        const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? 0;
        if (name === "cache hit") assert.ok(cached > 0, "Fireworks did not report a provider cache hit");
        const written = usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? 0;
        const input = (usage.prompt_tokens ?? usage.input_tokens) - cached - written;
        const output = usage.completion_tokens ?? usage.output_tokens;
        const expected = ((input + written) * 2.5 + cached * 0.25 + output * 12.5) / 1e6;
        let after;
        for (let attempt=0;attempt<5;attempt++) {
            after = await wallet();
            if (after.pack_balance !== before.pack_balance) break;
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        const paid = before.pack_balance - after.pack_balance;
        console.log(JSON.stringify({name,requestId:result.requestId,route:result.route,input,cached,output,paid,expected}));
        assert.ok(Math.abs(paid - expected) < 0.000000011, `Paid debit mismatch for ${name}`);
        assert.equal(after.tier_balance, before.tier_balance);
    }
    if (!cacheCheck) {
    await configure(testPermissions, 1);
    await new Promise(resolve => setTimeout(resolve, 11000));
    const before = await wallet();
    const result = await call(chatPath, { ...sharedChat, messages: [{role:"user", content:prompt()}] });
    assert.match(result.text, /paid balance only|quest.only/i);
    assert.deepEqual(await wallet(), before);
    console.log(JSON.stringify({name:"quest-only",requestId:result.requestId,paid:0,quest:0}));
    }
} finally {
    await configure(fixture.permissions, fixture.quest_pollen_only);
}
