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
import { writeFileSync } from "node:fs";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import {
    chatMessages,
    HISTORY_LIMIT,
    splitImages,
    splitReply,
    threadName,
    withoutToolCalls,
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
    return (
        withoutToolCalls(body.choices?.[0]?.message?.content ?? "") ||
        "(no answer)"
    );
}

// Answers `trigger` with the thread so far as context. People's messages after
// the trigger are left out, so each reply answers its own message even when
// several arrive close together. Polli Beta's own replies are all kept: answers
// run one at a time per thread, so they answer earlier messages.
async function answerIn(thread, client, trigger) {
    await thread.sendTyping();
    const [starter, history] = await Promise.all([
        thread.fetchStarterMessage().catch(() => null),
        thread.messages.fetch({ limit: HISTORY_LIMIT }),
    ]);
    const upToTrigger = (m) =>
        m.author.id === client.user.id || BigInt(m.id) <= BigInt(trigger.id);
    const messages = chatMessages({
        threadName: thread.name,
        starter: starter ?? undefined,
        // Oldest first, without Discord's notices ("thread created", pins).
        history: [...history.values()]
            .filter((m) => !m.system && upToTrigger(m))
            .reverse(),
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
    const { text, images } = splitImages(reply);
    for (const part of splitReply(text))
        await thread.send({ content: part, allowedMentions: NO_PINGS });
    // Charts, diagrams and tables arrive as hosted PNGs; attach them so
    // Discord shows the pictures. If Discord refuses the files (too large
    // for the channel, say), the links still reach the thread.
    if (!images.length) return;
    try {
        await thread.send({
            files: images.map((url, index) => ({
                attachment: url,
                name: `visual-${index + 1}.png`,
            })),
        });
    } catch (error) {
        console.error("polli-beta attachment failed:", error.message);
        await thread.send({
            content: images.join("\n"),
            allowedMentions: NO_PINGS,
        });
    }
}

// One answer at a time per thread, in message order, so each answer sees the
// replies to earlier questions.
const queues = new Map();
function inOrder(threadId, task) {
    const run = (queues.get(threadId) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => {});
    queues.set(threadId, tail);
    tail.then(() => queues.get(threadId) === tail && queues.delete(threadId));
    return run;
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
                    await inOrder(channel.id, () =>
                        answerIn(channel, client, message),
                    );
                return;
            }
            // In a test channel: a mention opens a thread for the conversation.
            if (CHANNELS.has(channel.id) && mentioned) {
                const thread = await message.startThread({
                    name: threadName(message.cleanContent),
                    autoArchiveDuration: 60,
                });
                // The trigger is the thread's starter, sent as `starter`.
                await inOrder(thread.id, () =>
                    answerIn(thread, client, message),
                );
            }
        } catch (error) {
            console.error("polli-beta message failed:", error);
        }
    });

    client.once(Events.ClientReady, (ready) => {
        // The container healthcheck waits for this file.
        writeFileSync("/tmp/ready", "");
        console.log(
            `Polli Beta online as ${ready.user.tag} in ${CHANNELS.size} channel(s)`,
        );
    });
    return client.login(process.env.DISCORD_TOKEN);
}

if (import.meta.url === `file://${process.argv[1]}`) await start();
