#!/usr/bin/env node
// Polli on Discord: a thin layer over the hosted `polli` agent. A mention in
// any server channel it can read opens a thread; inside a thread it answers
// mentions, and in its own threads also replies to itself. It sends the
// thread as context. Behaviour and tools live in apps/agents/polli/agent.json.
// Runs in the discord-bots-azure sandbox (deploy: polli-sandbox-deploy.sh).
//
// Environment:
//   DISCORD_TOKEN              Polli's bot token (Message Content intent on)
//   POLLINATIONS_API_KEY       sk_ key of the account that pays for answers
//   POLLINATIONS_BASE_URL      optional, default https://gen.pollinations.ai
import {
    Client,
    Events,
    GatewayIntentBits,
    Partials,
    SlashCommandBuilder,
} from "discord.js";
import {
    chatMessages,
    HISTORY_LIMIT,
    hourlyLimit,
    splitImages,
    splitReply,
    threadName,
    withoutToolCalls,
    withTrigger,
} from "./context.js";
import { fetchStatus, statusText } from "./status.js";

const MODEL = "community/pollinations-ai/polli";
const BASE_URL = (
    process.env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai"
).replace(/\/+$/, "");
// Each answer costs a model run plus tool calls; cap how many one person gets.
const ANSWERS_PER_HOUR = 10;
const allowed = hourlyLimit(ANSWERS_PER_HOUR);
// Never ping anyone, whatever the agent writes.
const NO_PINGS = { parse: [] };

const STATUS_COMMAND = new SlashCommandBuilder()
    .setName("polli")
    .setDescription("Pollinations support")
    .addSubcommand((subcommand) =>
        subcommand
            .setName("status")
            .setDescription("Show an issue or PR's state, reviews and checks")
            .addIntegerOption((option) =>
                option
                    .setName("number")
                    .setDescription("Issue or pull request number")
                    .setMinValue(1)
                    .setRequired(true),
            ),
    )
    .toJSON();

async function registerStatusCommand(application) {
    if (!application?.commands) return;
    const existing = await application.commands.fetch();
    if (existing.some((command) => command.name === "polli")) return;
    await application.commands.create(STATUS_COMMAND);
}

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
// several arrive close together. Polli's own replies are all kept: answers
// run one at a time per thread, so they answer earlier messages.
async function answerIn(thread, client, trigger) {
    await thread.sendTyping();
    const [starter, history] = await Promise.all([
        thread.fetchStarterMessage().catch(() => null),
        thread.messages.fetch({ limit: HISTORY_LIMIT }),
    ]);
    const upToTrigger = (m) =>
        m.author.id === client.user.id || BigInt(m.id) <= BigInt(trigger.id);
    const botRoleId = thread.guild?.roles.botRoleFor(client.user)?.id;
    const messages = chatMessages({
        threadName: thread.name,
        starter: starter ?? undefined,
        // Oldest first, without Discord's notices ("thread created", pins).
        history: withTrigger(
            [...history.values()]
                .filter((m) => !m.system && upToTrigger(m))
                .reverse(),
            trigger,
            starter,
        ),
        botId: client.user.id,
        botRoleId,
    });
    let reply;
    try {
        reply = await ask(messages);
    } catch (error) {
        console.error("polli request failed:", error.message);
        reply = "Polli couldn't answer that just now. Try again in a moment.";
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
        console.error("polli attachment failed:", error.message);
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
    for (const name of ["DISCORD_TOKEN", "POLLINATIONS_API_KEY"])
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
        if (message.author.bot || message.mentions.everyone || !message.guild)
            return;
        // Discord suggests the bot's own role (@Polli) as often as the bot
        // itself; either one counts as a mention.
        const mentioned =
            message.mentions.users.has(client.user.id) ||
            message.mentions.roles.some(
                (role) => role.tags?.botId === client.user.id,
            );
        const channel = message.channel;
        try {
            const answering = channel.isThread()
                ? mentioned ||
                  (channel.ownerId === client.user.id &&
                      (await isReplyToMe(message, client)))
                : mentioned;
            if (!answering) return;
            if (!allowed(message.author.id)) {
                await message.reply({
                    content: `You've reached Polli's limit of ${ANSWERS_PER_HOUR} answers an hour. Try again a bit later.`,
                    allowedMentions: NO_PINGS,
                });
                return;
            }
            // Inside a thread: answer there.
            if (channel.isThread()) {
                await inOrder(channel.id, () =>
                    answerIn(channel, client, message),
                );
                return;
            }
            // In a channel: a mention opens a thread for the conversation.
            const thread = await message.startThread({
                name: threadName(message.cleanContent),
                autoArchiveDuration: 60,
            });
            // The trigger is the thread's starter, sent as `starter`.
            await inOrder(thread.id, () => answerIn(thread, client, message));
        } catch (error) {
            console.error("polli message failed:", error);
        }
    });

    client.on(Events.InteractionCreate, async (interaction) => {
        if (
            !interaction.isChatInputCommand() ||
            interaction.commandName !== "polli" ||
            interaction.options.getSubcommand() !== "status"
        )
            return;
        try {
            await interaction.deferReply();
            const data = await fetchStatus(
                interaction.options.getInteger("number", true),
            );
            await interaction.editReply({
                content: statusText(data),
                allowedMentions: NO_PINGS,
            });
        } catch (error) {
            console.error("polli status failed:", error.message);
            const content =
                "Couldn't reach GitHub just now. Try again in a moment.";
            if (interaction.deferred || interaction.replied)
                await interaction.editReply(content).catch(() => {});
            else
                await interaction
                    .reply({ content, ephemeral: true })
                    .catch(() => {});
        }
    });

    // The sandbox deploy waits for this line in bot.log.
    client.once(Events.ClientReady, (ready) => {
        registerStatusCommand(ready.application).catch((error) =>
            console.error("polli command registration failed:", error.message),
        );
        console.log(
            `Polli online as ${ready.user.tag} in ${ready.guilds.cache.size} server(s)`,
        );
    });
    return client.login(process.env.DISCORD_TOKEN);
}

if (import.meta.url === `file://${process.argv[1]}`) await start();
