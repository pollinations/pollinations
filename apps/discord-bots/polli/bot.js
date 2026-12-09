#!/usr/bin/env node
// Polli on Discord. The hosted `polli` agent (apps/agents/polli/agent.json)
// answers through Pollinations' own agent runtime and MCP servers. This
// process adds what a hosted agent cannot know or do: who is asking (Discord
// roles), what they may see (private channels), GitHub writes, Discord search,
// issue subscriptions, DMs and the local code graph. Those run here as
// function tools the agent calls through /v1/responses (tools.js), with the
// asker's identity taken from the gateway event, never from model output.
// Runs in the discord-bots-azure sandbox (deploy: polli-sandbox-deploy.sh).
//
// Environment (names only; values live in secrets/env.json):
//   DISCORD_TOKEN, POLLINATIONS_API_KEY   required
//   POLLINATIONS_BASE_URL                 optional, default https://gen.pollinations.ai
//   GITHUB_APP_ID, GITHUB_INSTALLATION_ID, GITHUB_PRIVATE_KEY  GitHub App, or POLLI_PAT
//   GITHUB_PROJECT_PAT                    Projects V2 (Apps cannot reach it)
//   POLLI_DATA_DIR                        subscriptions db and code clone, default ./data
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
    ActivityType,
    ApplicationCommandType,
    Client,
    Events,
    GatewayIntentBits,
    Partials,
} from "discord.js";
import {
    describePending,
    createBatcher,
    INLINE_HISTORY_LIMIT,
    INLINE_SYSTEM_PROMPT,
    inlineHistory,
    inlineText,
} from "./batching.js";
import { codeSearchTool, syncRepo } from "./code-search.js";
import {
    chatMessages,
    emptyText,
    extractMedia,
    HISTORY_LIMIT,
    hourlyLimit,
    identity,
    splitImages,
    statusPicker,
    threadName,
    userMessage,
    withoutToolCalls,
    withReplyContext,
} from "./context.js";
import { discordSearchTool } from "./discord-search.js";
import { createEvidenceStore, loopGuard } from "./evidence.js";
import { githubAuth, githubTools } from "./github.js";
import { graphqlClient, prTools } from "./github-pr.js";
import { projectTools } from "./github-projects.js";
import { deliver, renderVisuals } from "./media.js";
import { mcpServer, visualRenderers } from "./mcp-client.js";
import { modeChange, systemMessages } from "./prompts.js";
import {
    answerOrRetry,
    deliverReply,
    FORMAT_FAILED_TEXT,
    ReplyPlanError,
    workingReactions,
} from "./replies.js";
import {
    handleDm,
    openSubscriptions,
    startNotifier,
    subscriptionTools,
} from "./subscriptions.js";
import {
    answerText,
    converse,
    ROLES,
    roleOf,
    sharedRole,
    toInput,
} from "./tools.js";

const MODEL = "community/pollinations-ai/polli";
const GITHUB_REPO_URL = "https://github.com/pollinations/pollinations.git";
// Each member answer costs a model run plus tool calls; cap how many one
// member gets. Collaborators and admins are not limited.
const MEMBER_ANSWERS_PER_HOUR = 10;
// A merge announced in this channel by this webhook refreshes the code clone.
const PR_MERGE_CHANNEL_ID = "1433858964658852081";
const PR_MERGE_WEBHOOK_ID = "1433141915397652532";
// Never ping anyone beyond the people being answered.
const NO_PINGS = { parse: [] };

const env = process.env;
const BASE_URL = (env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai").replace(
    /\/+$/,
    "",
);
const DATA_DIR = env.POLLI_DATA_DIR || join(process.cwd(), "data");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A POST to gen. Network errors, 429 and 5xx are retried (3 attempts, 5 s
// apart, as the old Polli did); any other failure, 402 included, is final.
async function post(path, body) {
    let failure;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(5000);
        try {
            const response = await fetch(`${BASE_URL}${path}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.POLLINATIONS_API_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
                // Tool calls (code and web search) can take a while.
                signal: AbortSignal.timeout(180_000),
            });
            if (response.ok) return await response.json();
            failure = new Error(
                `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
            );
            if (response.status < 500 && response.status !== 429) throw failure;
        } catch (error) {
            failure = error;
            if (error === failure && /^HTTP [1-4]/.test(error.message) && !/^HTTP 429/.test(error.message))
                throw error;
        }
    }
    throw failure;
}

// One agent run: the conversation so far plus the tools the asker may use.
// Calls the agent makes come back as `function_call` items for converse().
async function askAgent(input, tools) {
    const body = await post("/v1/responses", {
        model: MODEL,
        input,
        ...(tools.length ? { tools } : {}),
    });
    return body.output ?? [];
}

// A plain model call for the PR review tool and the notifier's wording.
async function chat(model, messages, { temperature, max_tokens } = {}) {
    const body = await post("/v1/chat/completions", {
        model,
        messages,
        ...(temperature === undefined ? {} : { temperature }),
        ...(max_tokens === undefined ? {} : { max_tokens }),
    });
    return body.choices?.[0]?.message?.content ?? "";
}

// execFile that always resolves, so the code tools see exit codes and output.
const run = (cmd, args, { cwd, timeout } = {}) =>
    new Promise((resolve, reject) => {
        execFile(
            cmd,
            args,
            { cwd, timeout, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error?.killed || error?.code === "ETIMEDOUT")
                    return reject(Object.assign(error, { timedOut: true }));
                if (error && typeof error.code !== "number" && error.code !== undefined)
                    return reject(error);
                resolve({ code: error?.code ?? 0, stdout, stderr });
            },
        );
    });

function buildTools({ store }) {
    const auth = githubAuth({ env });
    const graphql = graphqlClient({ auth, fetch });
    const github = auth.hasAuth()
        ? [
              ...githubTools({ auth, fetch }),
              ...prTools({ auth, fetch, ask: chat }),
              ...projectTools({ auth, fetch }),
              ...subscriptionTools({ store, graphql: (q, v) => graphql(q, v).then(unwrap) }),
          ]
        : [];
    return {
        tools: [
            ...github,
            discordSearchTool(),
            codeSearchTool({ repoDir: join(DATA_DIR, "repo"), run }),
        ],
        auth,
        graphql: (q, v) => graphql(q, v).then(unwrap),
    };
}

// graphqlClient resolves {data} or {error}; the subscription code wants data
// or a thrown error.
function unwrap(result) {
    if (result.error) throw new Error(result.error);
    return result.data;
}

const sourceUrl = (message) => message.url;

const parseJson = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
};

// A request's role. Assist on someone else's message (`assistant` is the
// person who clicked it) gets the lower of the two roles, so neither borrows
// the other's rights.
const roleFor = ({ member, assistant }) =>
    assistant ? Math.min(roleOf(member), roleOf(assistant.member)) : roleOf(member);

// `injected` lets tests drive the whole bot with a fake Discord client.
export function start({ client: injected } = {}) {
    for (const name of ["DISCORD_TOKEN", "POLLINATIONS_API_KEY"])
        if (!env[name]) throw new Error(`${name} is required`);
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

    const client =
        injected ??
        new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMembers,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.GuildMessageReactions,
            GatewayIntentBits.DirectMessages,
            GatewayIntentBits.MessageContent,
        ],
        partials: [Partials.Channel],
        allowedMentions: { parse: [] },
    });

    const store = openSubscriptions(join(DATA_DIR, "subscriptions.db"));
    const { tools, auth, graphql } = buildTools({ store });
    const evidence = createEvidenceStore();
    const memberLimit = hourlyLimit(MEMBER_ANSWERS_PER_HOUR);
    const visuals = visualRenderers(
        mcpServer({ baseUrl: BASE_URL, apiKey: env.POLLINATIONS_API_KEY })("visuals"),
    );

    // The shared code clone: on start and whenever a merge is announced.
    let syncing = null;
    const sync = () =>
        (syncing ??= syncRepo({
            repoDir: join(DATA_DIR, "repo"),
            run,
            url: GITHUB_REPO_URL,
            branch: "main",
        })
            .catch((error) => console.error("polli repo sync failed:", error.message))
            .finally(() => {
                syncing = null;
            }));

    // Answers a batch of requests (usually one) in a thread or channel.
    // Returns the requests the agent deferred to a later turn.
    async function respond(request, turn, { base, inline = false }) {
        const { channel } = request;
        // One role per distinct person (the lowest any of their requests
        // carries); several people share member rights.
        const roles = new Map();
        const note = (r) =>
            roles.set(r.user.id, Math.min(roles.get(r.user.id) ?? ROLES.admin, roleFor(r)));
        const rolesOf = () => sharedRole([...roles.values()]);
        for (const r of turn.batch) note(r);
        const assisted = () => turn.batch.some((r) => r.assistant);
        const first = request.sourceMessage;
        // An Assist by someone else never sees the author's earlier evidence.
        const replay = request.assistant ? [] : evidence.replay(channel.id, request.user.id);
        const ctx = {
            role: rolesOf(),
            scope: assisted() ? "public" : "caller",
            userId: request.user.id,
            username: request.user.username,
            userName: request.user.username,
            displayName: request.user.displayName ?? request.user.username,
            member: request.member,
            client,
            guild: channel.guild,
            guildId: channel.guildId,
            channelId: channel.id,
            channel,
            messageId: first.id,
            messageUrl: sourceUrl(first),
        };
        const system = systemMessages({
            role: ctx.role,
            message: first,
            location: {
                sourceChannelId: first.channelId,
                parentChannelId: channel.parentId ?? undefined,
                channelId: channel.id,
                threadId: channel.isThread?.() ? channel.id : undefined,
            },
        });
        const batchMessages = () => turn.batch.map((r) => r.sourceMessage);
        const react = (message, emoji) => message.react(emoji);
        const guard = loopGuard();

        const typing = setInterval(() => channel.sendTyping().catch(() => {}), 8000);
        channel.sendTyping().catch(() => {});
        let result;
        try {
            result = await converse({
                ask: askAgent,
                messages: [...system, ...base],
                tools,
                ctx,
                replay,
                guard,
                onRound: (output) =>
                    workingReactions(answerText(output), {
                        messages: batchMessages(),
                        channel,
                        send: async () => {},
                        react,
                        warn: console.error,
                    }).catch((error) => console.error("polli reaction failed:", error.message)),
                ingest: async ({ hadCalls }) => {
                    const pending = turn.takePending({
                        allowMixed: !hadCalls,
                        evidence: replay.length > 0,
                    });
                    if (!pending.length) return [];
                    for (const item of pending) note(item);
                    const before = ctx.role;
                    ctx.role = rolesOf();
                    if (turn.mixed || assisted()) ctx.scope = "public";
                    const added = describePending(pending);
                    return ctx.role === before
                        ? added
                        : [{ role: "system", content: modeChange(ctx.role) }, ...added];
                },
            });
        } finally {
            clearInterval(typing);
        }
        evidence.record(channel.id, request.user.id, result.calls, result.outputs);

        let text = await answerOrRetry(result.text, {
            hasFiles: false,
            retry: async (prompt) =>
                answerText(
                    await askAgent([...result.input, { role: "user", content: prompt }], []),
                ),
        });

        // An issue Polli just opened ends the conversation: link it, forget
        // the evidence, and archive the thread if nothing else is waiting.
        // Only a github_issue create counts: comments and closes carry an
        // issue_url too but do not end the conversation.
        const created = result.outputs
            .map((output, index) => {
                const call = result.calls[index];
                return call?.name === "github_issue" &&
                    ["create", "create_sub_issue"].includes(parseJson(call.arguments)?.action)
                    ? parseJson(output)
                    : null;
            })
            .find((output) => output?.success && output?.issue_url);
        if (created) {
            const link = created.issue_number
                ? `[Issue #${created.issue_number}](<${created.issue_url}>)`
                : `[Issue](<${created.issue_url}>)`;
            if (!text.includes(created.issue_url))
                text = text.trimStart().startsWith("<polli_reply>")
                    ? text
                    : `${text}\n\n${link}`;
            evidence.clear(channel.id);
        }

        // Reply planning decides which messages get replies and reactions;
        // each body is rendered (tables, diagrams, math) and delivered.
        const authors = [...new Set(batchMessages().map((m) => m.author.id))];
        const send = async (body, { replyTo, files = [], mentionAuthor = true }) => {
            const { text: bare, images: hosted } = splitImages(body);
            const rendered = await renderVisuals(bare, visuals);
            await deliver(
                channel,
                {
                    text: rendered.text,
                    images: rendered.images,
                    files: [
                        ...files,
                        ...hosted.map((url, index) => ({
                            attachment: url,
                            name: `visual-${index + 1}.png`,
                        })),
                    ],
                },
                {
                    replyTo,
                    allowedMentions: { parse: [], users: authors, repliedUser: mentionAuthor },
                },
            );
        };
        let deferred;
        try {
            deferred = await deliverReply(text || "Here's the result:", {
                messages: batchMessages(),
                channel,
                send,
                react,
                mentionAuthor: !inline,
                warn: console.error,
            });
        } catch (error) {
            if (!(error instanceof ReplyPlanError)) throw error;
            await channel.send({ content: FORMAT_FAILED_TEXT, allowedMentions: NO_PINGS });
            return turn.batch.slice(1);
        }
        if (created && !inline && turn.batch.length <= 1 && !turn.waiting?.() && channel.isThread?.())
            await channel.setArchived(true).catch((error) =>
                console.error("polli archive failed:", error.message),
            );
        return turn.batch.filter((r) => deferred.includes(String(r.sourceMessage.id)));
    }

    // A thread's context: its title, the message it started from, then its
    // history up to this message. `content` replaces the trigger's own text
    // (reply context, or a placeholder when it has no words).
    async function threadContext(thread, request) {
        const trigger = request.sourceMessage;
        const asTrigger = (m) =>
            m.id === trigger.id
                ? {
                      id: m.id,
                      system: m.system,
                      author: m.author,
                      content: request.text,
                      attachments: m.attachments,
                      embeds: m.embeds,
                  }
                : m;
        const [starter, history] = await Promise.all([
            thread.fetchStarterMessage().catch(() => null),
            thread.messages.fetch({ limit: HISTORY_LIMIT }),
        ]);
        // People's messages after the trigger are left out, so each reply
        // answers its own message; the bot's own replies are all kept.
        const upToTrigger = (m) =>
            m.author.id === client.user.id || BigInt(m.id) <= BigInt(trigger.id);
        return chatMessages({
            threadName: thread.name,
            starter: starter ? asTrigger(starter) : undefined,
            history: [...history.values()]
                .filter((m) => !m.system && upToTrigger(m))
                .map(asTrigger)
                .reverse(),
            botId: client.user.id,
        });
    }

    const batcher = createBatcher({
        run: async (request, turn) =>
            respond(request, turn, {
                base: await threadContext(request.channel, request),
            }),
        canRead: (channel, user) =>
            channel
                .permissionsFor?.(user.id)
                ?.has(["ViewChannel", "ReadMessageHistory"]) ?? false,
        refreshHistory: async () => {},
        log: (error) => console.error("polli turn failed:", error?.message ?? error),
    });

    // The words Polli answers: the message without its mentions of Polli,
    // with the message it replies to in front, or a placeholder when empty.
    async function triggerText(message) {
        const mention = new RegExp(`<@!?${client.user.id}>`, "g");
        const text = message.content.replaceAll(mention, "").trim();
        const replied = message.reference?.messageId
            ? await message.fetchReference().catch(() => null)
            : null;
        return withReplyContext(text, replied, message.author) || emptyText(extractMedia(message));
    }

    const requestFor = async (message, channel, assistant) => {
        const media = extractMedia(message);
        return {
            channel,
            user: message.author,
            member: message.member,
            ...(assistant ? { assistant } : {}),
            sourceMessage: message,
            text: await triggerText(message),
            imageUrls: media.images,
            videoUrls: media.videos,
            fileUrls: media.files,
        };
    };

    // The person who asked (the Assist clicker, if any) pays the member limit.
    const limited = async (message, assistant) => {
        const user = assistant?.user ?? message.author;
        if (roleFor({ member: message.member, assistant }) > ROLES.member || memberLimit(user.id))
            return false;
        await message.reply({
            content: `You've reached Polli's limit of ${MEMBER_ANSWERS_PER_HOUR} answers an hour. Try again a bit later.`,
            allowedMentions: NO_PINGS,
        });
        return true;
    };

    // Answers `message`: in its thread, or in a new one opened from it.
    async function open(message, assistant) {
        if (await limited(message, assistant)) return;
        if (message.channel.isThread()) {
            await batcher.submit(await requestFor(message, message.channel, assistant));
            return;
        }
        let thread;
        try {
            thread = await message.startThread({
                name: threadName(message.cleanContent),
                autoArchiveDuration: 60,
            });
        } catch (error) {
            console.error("polli thread failed:", error.message);
            await message.reply({
                content:
                    error.code === 50013
                        ? "I don't have permission to create threads. Please grant me 'Create Public Threads'."
                        : "Couldn't create a thread. Please try again.",
                allowedMentions: NO_PINGS,
            });
            return;
        }
        await batcher.submit(await requestFor(message, thread, assistant));
    }

    // A reply to Polli in a thread it did not open: a short, in-place answer
    // with the channel's recent messages for context and no ping.
    async function inlineAnswer(message) {
        const media = extractMedia(message);
        const text = inlineText(message.content, Boolean(media.images.length + media.videos.length + media.files.length));
        const fetched = await message.channel.messages
            .fetch({ limit: INLINE_HISTORY_LIMIT })
            .catch(() => new Map());
        const request = {
            channel: message.channel,
            user: message.author,
            member: message.member,
            sourceMessage: message,
            text,
        };
        const trigger = userMessage(
            { ...message, author: message.author, content: text, attachments: message.attachments, embeds: message.embeds },
            client.user.id,
        );
        const turn = {
            batch: [request],
            mixed: false,
            authorIds: () => [message.author.id],
            takePending: () => [],
        };
        try {
            await respond(request, turn, {
                inline: true,
                base: [
                    { role: "system", content: INLINE_SYSTEM_PROMPT },
                    ...inlineHistory([...fetched.values()], message.id, identity),
                    trigger,
                ],
            });
        } catch (error) {
            console.error("polli inline failed:", error.message);
            await message.reply({
                content: "Sorry, I encountered an error processing your request.",
                allowedMentions: NO_PINGS,
            });
        }
    }

    async function repliesToMe(message) {
        if (!message.reference?.messageId) return false;
        const replied = await message.fetchReference().catch(() => null);
        return replied?.author.id === client.user.id;
    }

    client.on(Events.MessageCreate, async (message) => {
        if (message.author.id === client.user.id) return;
        try {
            // A merge announcement refreshes the code clone.
            if (
                message.channelId === PR_MERGE_CHANNEL_ID &&
                message.webhookId === PR_MERGE_WEBHOOK_ID
            ) {
                sync();
                return;
            }
            if (message.author.bot) return;
            // Direct messages: subscriptions and privacy help only.
            if (!message.guild) {
                await message.channel.sendTyping().catch(() => {});
                await message.reply({
                    content: await handleDm(message.content, message.author.id, message.channel.id, { store, graphql }),
                    allowedMentions: NO_PINGS,
                });
                return;
            }
            // Discord suggests the bot's own role (@Polli) as often as the
            // bot itself; either one counts as a mention.
            const mentioned =
                !message.mentions.everyone &&
                (message.mentions.users.has(client.user.id) ||
                    message.mentions.roles.some((role) => role.tags?.botId === client.user.id));
            const channel = message.channel;
            if (!channel.isThread()) {
                if (mentioned) await open(message);
                return;
            }
            if (mentioned) {
                await open(message);
                return;
            }
            // In a thread, a reply to Polli is answered; in a thread Polli
            // did not open it is answered inline. While a turn runs, further
            // messages in the thread join it.
            const reply = await repliesToMe(message);
            if (reply && channel.ownerId !== client.user.id) {
                if (!(await limited(message))) await inlineAnswer(message);
                return;
            }
            if (reply || batcher.isBusy(channel.id)) await open(message);
        } catch (error) {
            console.error("polli message failed:", error);
        }
    });

    // Apps → Assist: treat any message as if its author had mentioned Polli.
    client.on(Events.InteractionCreate, async (interaction) => {
        if (!interaction.isMessageContextMenuCommand()) return;
        if (interaction.commandName !== "Assist") return;
        try {
            await interaction.deferReply({ ephemeral: true });
            await interaction.deleteReply();
            const target = interaction.targetMessage;
            if (!target.guild) return;
            await open(
                target,
                interaction.user.id === target.author.id
                    ? undefined
                    : { user: interaction.user, member: interaction.member },
            );
        } catch (error) {
            console.error("polli assist failed:", error.message);
        }
    });

    const nextStatus = statusPicker();
    const rotateStatus = (user) =>
        user.setPresence({
            activities: [
                { name: "Custom Status", type: ActivityType.Custom, state: nextStatus() },
            ],
        });

    // The sandbox deploy waits for this line in bot.log.
    client.once(Events.ClientReady, async (ready) => {
        console.log(
            `Polli online as ${ready.user.tag} in ${ready.guilds.cache.size} server(s)`,
        );
        await ready.application.commands
            .set([{ name: "Assist", type: ApplicationCommandType.Message }])
            .catch((error) => console.error("polli command sync failed:", error.message));
        rotateStatus(ready.user);
        setInterval(() => rotateStatus(ready.user), 60_000).unref();
        sync();
        if (auth.hasAuth())
            startNotifier({
                store,
                graphql,
                ask: (prompt) => chat("gpt-6-luna", [{ role: "user", content: prompt }]),
                discord: {
                    sendDm: (userId, text) =>
                        client.users.send(userId, { content: text, allowedMentions: NO_PINGS }),
                    // Only the subscriber is pinged; issue text may name anyone.
                    sendChannel: async (channelId, text, userId) =>
                        (await client.channels.fetch(channelId)).send({
                            content: text,
                            allowedMentions: { parse: [], users: userId ? [userId] : [] },
                        }),
                },
            });
    });
    return injected ? client : client.login(env.DISCORD_TOKEN);
}

if (import.meta.url === `file://${process.argv[1]}`) await start();
