import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Issue 171: CatGPT billed every mention from every Discord user on the
// shared org key with no per-user cap (polli — the org's own bot in the same
// directory — caps at 10 answers/hour). This harness imports the real bot.ts
// with discord.js and axios stubbed, then fires 11 mentions from one user and
// asserts only 10 reach the provider; the 11th is refused in-chat.

register(pathToFileURL("./stub-loader.mjs").href);

process.env.BOT_TOKEN_CATGPT = "stub-token";
process.env.TEXT_POLLINATIONS_TOKEN = "sk_test";
process.env.CATGPT_CHANNEL_ID = "chan-1";

// publishImage() uses global fetch; count and accept it.
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(null, { status: 200 });

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const mentionFrom = (user) => ({
    author: {
        bot: false,
        id: user,
        username: `user-${user}`,
        displayAvatarURL: () => "https://cdn.example/avatar.png",
    },
    id: `msg-${user}-${Math.random().toString(36).slice(2, 8)}`,
    content: "<@bot-1> please draw a comic",
    mentions: { users: { has: (id) => id === "bot-1" } },
    channel: { sendTyping: async () => {} },
    reply: async () => {
        globalThis.__stubReplies += 1;
    },
});

test("one user's 11th mention in an hour spends nothing on the org key", async () => {
    globalThis.__stubReplies = 0;
    await import("../catgpt/bot.ts");
    const [client] = globalThis.__stubClients;
    assert.ok(client, "the bot constructed its discord client");

    for (let i = 0; i < 11; i += 1) {
        client.emit("messageCreate", mentionFrom("attacker"));
        await settle();
    }
    await settle();

    assert.equal(globalThis.__stubProviderCalls.text, 10);
    assert.equal(globalThis.__stubProviderCalls.image, 10);
    // 10 comic replies plus the in-chat refusal.
    assert.equal(globalThis.__stubReplies, 11);
    globalThis.fetch = originalFetch;
});

test("a second user is not affected by the first user's cap", async () => {
    globalThis.__stubReplies = 0;
    const [client] = globalThis.__stubClients;
    client.emit("messageCreate", mentionFrom("someone-else"));
    await settle();

    assert.equal(globalThis.__stubProviderCalls.text, 11);
    globalThis.fetch = originalFetch;
});
