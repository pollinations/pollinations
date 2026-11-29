#!/usr/bin/env node
// Polli Beta on Discord: a thin layer over the hosted `polli-beta` agent, run
// next to the current Polli for testing. It answers only in the listed test
// channels, behaves like the current Polli (a mention opens a thread; inside
// its threads it answers mentions and replies to itself), and sends the
// thread as context. Behaviour and tools live in apps/agents/polli/agent.json.
//
// Environment:
//   DISCORD_TOKEN              Polli Beta's bot token (Message Content intent on)
//   POLLINATIONS_API_KEY       sk_ key of the account that pays for answers
//   POLLI_BETA_CHANNEL_IDS     comma-separated test channel IDs
//   POLLINATIONS_BASE_URL      optional, default https://gen.pollinations.ai
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import {
    chatMessages,
    HISTORY_LIMIT,
    splitReply,
    threadName,
} from "./context.js";

const MODEL = "community/pollinations-ai/polli-beta";
const BASE_URL = (
    process.env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai"
).replace(/\/+$/, "");
const CHANNELS = new Set(
    (process.env.POLLI_BETA_CHANNEL_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
);
// Never ping anyone, whatever the agent writes.
const NO_PINGS = { parse: [] };

async function ask(messages) {
    const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: MODEL, messages }),
        // Tool calls (code and web search) can take a while.
        signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok)
        throw new Error(
            `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
        );
    const body = await response.json();
    return body.choices?.[0]?.message?.content?.trim() || "(no answer)";
}

async function answerIn(thread, client) {
    await thread.sendTyping();
    const [starter, history] = await Promise.all([
        thread.fetchStarterMessage().catch(() => null),
        thread.messages.fetch({ limit: HISTORY_LIMIT }),
    ]);
    const messages = chatMessages({
        threadName: thread.name,
        starter: starter ?? undefined,
        // Oldest first, without Discord's own notices ("thread created", pins).
        history: [...history.values()].filter((m) => !m.system).reverse(),
        botId: client.user.id,
    });
    let reply;
    try {
        reply = await ask(messages);
    } catch (error) {
        console.error("polli-beta request failed:", error.message);
        reply =
            "Polli Beta couldn't answer that just now. Try again in a moment.";
    }
    for (const part of splitReply(reply))
        await thread.send({ content: part, allowedMentions: NO_PINGS });
}

async function isReplyToMe(message, client) {
    if (!message.reference?.messageId) return false;
    const replied = await message.fetchReference().catch(() => null);
    return replied?.author.id === client.user.id;
}

export function start() {
    for (const name of [
        "DISCORD_TOKEN",
        "POLLINATIONS_API_KEY",
        "POLLI_BETA_CHANNEL_IDS",
    ])
        if (!process.env[name]) throw new Error(`${name} is required`);

    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
        ],
        partials: [Partials.Channel],
    });

    client.on(Events.MessageCreate, async (message) => {
        if (message.author.bot || message.mentions.everyone) return;
        const mentioned = message.mentions.users.has(client.user.id);
        const channel = message.channel;
        try {
            // Inside a thread Polli Beta opened in a test channel.
            if (channel.isThread()) {
                if (
                    !CHANNELS.has(channel.parentId) ||
                    channel.ownerId !== client.user.id
                )
                    return;
                if (mentioned || (await isReplyToMe(message, client)))
                    await answerIn(channel, client);
                return;
            }
            // In a test channel: a mention opens a thread for the conversation.
            if (CHANNELS.has(channel.id) && mentioned) {
                const thread = await message.startThread({
                    name: threadName(message.cleanContent),
                    autoArchiveDuration: 60,
                });
                await answerIn(thread, client);
            }
        } catch (error) {
            console.error("polli-beta message failed:", error);
        }
    });

    client.once(Events.ClientReady, (ready) =>
        console.log(
            `Polli Beta online as ${ready.user.tag} in ${CHANNELS.size} channel(s)`,
        ),
    );
    return client.login(process.env.DISCORD_TOKEN);
}

if (import.meta.url === `file://${process.argv[1]}`) await start();
