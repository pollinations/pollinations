import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Issue 171 (opposite-prompt leg): the bot billed every mention from every
// Discord user on the shared org key with no per-user cap. Same harness as the
// CatGPT leg: real bot.ts, stubbed discord.js/axios, 11 mentions, 10 spend.

register(pathToFileURL("./stub-loader.mjs").href);

process.env.BOT_TOKEN_OPPOSITE_PROMPT = "stub-token";
process.env.TEXT_POLLINATIONS_TOKEN = "sk_test";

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
    content: "<@bot-1> a calm lake at dawn",
    mentions: { users: { has: (id) => id === "bot-1" } },
    channelId: "chan-1",
    channel: { sendTyping: async () => {} },
    reply: async () => {
        globalThis.__stubReplies += 1;
    },
});

test("one user's 11th mention in an hour spends nothing on the org key", async () => {
    globalThis.__stubReplies = 0;
    await import("../opposite-prompt/bot.ts");
    const [client] = globalThis.__stubClients;
    assert.ok(client, "the bot constructed its discord client");

    for (let i = 0; i < 11; i += 1) {
        client.emit("messageCreate", mentionFrom("attacker"));
        await settle();
    }
    await settle();

    assert.equal(globalThis.__stubProviderCalls.text, 10);
    assert.equal(globalThis.__stubProviderCalls.image, 10);
    assert.equal(globalThis.__stubReplies, 11);
    globalThis.fetch = originalFetch;
});
