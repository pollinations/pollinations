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
    MessageFlags,
    Partials,
} from "discord.js";
import {
    createBatcher,
    describePending,
    FAILURE_TEXT,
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
    historyMarkers,
    hourlyLimit,
    identity,
    splitImages,
    statusPicker,
    threadName,
    userMessage,
    withReplyContext,
} from "./context.js";
import { discordSearchTool, rejectSearchRateLimit } from "./discord-search.js";
import { createEvidenceStore, loopGuard } from "./evidence.js";
import { githubAuth, githubTools } from "./github.js";
import { graphqlClient, prTools } from "./github-pr.js";
import { projectTools } from "./github-projects.js";
import { mcpServer, visualRenderers } from "./mcp-client.js";
import { deliver, renderVisuals } from "./media.js";
import { modeChange, systemMessages } from "./prompts.js";
import {
    answerOrRetry,
    deliverReply,
    FORMAT_FAILED_TEXT,
    ReplyPlanError,
    workingReactions,
} from "./replies.js";
import {
    afterClick,
    autoSubscribe,
    engagedIssues,
    handleDm,
    notificationMessage,
    openSubscriptions,
    pressButton,
    startNotifier,
    subscriptionTools,
} from "./subscriptions.js";
import {
    answerText,
    converse,
    finalText,
    ROLES,
    readCache,
    roleOf,
    sharedRole,
} from "./tools.js";

const MODEL = "community/pollinations-ai/polli";
// The old Polli's fallback (config.ai.fallback_model). Gen's agent runtime
// takes no per-request base model, so the retry asks this plain model
// instead: the bot's own tools and prompt still apply, the agent's hosted
// MCP tools do not.
const FALLBACK_MODEL = "z-ai/glm-5.3";
// The plain model for the notifier's wording, as the PR review tool uses.
const NOTIFIER_MODEL = "openai/gpt-6-luna";
const MEDIA_HOST = "https://media.pollinations.ai/";
const GITHUB_REPO_URL = "https://github.com/pollinations/pollinations.git";
// Each member answer costs a model run plus tool calls; cap how many one
// member gets. Collaborators and admins are not limited.
const MEMBER_ANSWERS_PER_HOUR = 10;
// A merge announced in this channel by this webhook refreshes the code clone.
const PR_MERGE_CHANNEL_ID = "1433858964658852081";
const PR_MERGE_WEBHOOK_ID = "1433141915397652532";
// Never ping anyone beyond the people being answered.
const NO_PINGS = { parse: [] };
// Discord's "Cannot send messages to this user": DMs are closed.
const DMS_CLOSED = 50007;

const env = process.env;
const BASE_URL = (
    env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai"
).replace(/\/+$/, "");
const DATA_DIR = env.POLLI_DATA_DIR || join(process.cwd(), "data");

const REQUEST_TIMEOUT_MS = 240_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A POST to gen. Network errors and every HTTP error but 402 (no balance)
// are retried, 3 attempts 5 s apart, as the old Polli did; after an HTTP
// error the retries use `fallback` as the model when one is given. An agent
// run with tools can take minutes, so a timeout is final: retrying would run
// and bill the whole turn again. Only the status leaves here: an error body
// can echo request text.
async function post(path, body, signal, fallback) {
    let failure;
    let model = body.model;
    for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(5000);
        let response;
        try {
            response = await fetch(`${BASE_URL}${path}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.POLLINATIONS_API_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(model ? { ...body, model } : body),
                signal: signal
                    ? AbortSignal.any([
                          signal,
                          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                      ])
                    : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            if (signal?.aborted || error?.name === "TimeoutError") throw error;
            failure = error;
            continue;
        }
        if (response.ok) return await response.json();
        await response.body?.cancel();
        failure = Object.assign(new Error(`HTTP ${response.status}`), {
            name: "HttpError",
            status: response.status,
        });
        console.warn(
            `polli gen attempt ${attempt + 1} failed:`,
            describe(failure),
        );
        if (response.status === 402) throw failure;
        model = fallback ?? model;
    }
    throw failure;
}

// What a log line says about an error: its class, HTTP status and code only.
// Messages, bodies and stacks can carry user text, upstream bodies or tokens.
export const describe = (error) =>
    [
        error?.name ?? typeof error,
        error?.status === undefined ? null : `(HTTP ${error.status})`,
        error?.code === undefined ? null : `code ${error.code}`,
    ]
        .filter(Boolean)
        .join(" ");

// Log lines carry a timestamp and level, as the old Polli's did.
export const stamp =
    (write, level) =>
    (...args) =>
        write(new Date().toISOString(), level, ...args);

// One agent run: the conversation so far plus the tools the asker may use.
// Calls the agent makes come back as `function_call` items for converse().
async function askAgent(input, tools) {
    const body = await post(
        "/v1/responses",
        { model: MODEL, input, ...(tools.length ? { tools } : {}) },
        undefined,
        FALLBACK_MODEL,
    );
    return body.output ?? [];
}

// A plain model call for the PR review tool and the notifier's wording.
async function chat(model, messages, { temperature, max_tokens, signal } = {}) {
    const body = await post(
        "/v1/chat/completions",
        {
            model,
            messages,
            ...(temperature === undefined ? {} : { temperature }),
            ...(max_tokens === undefined ? {} : { max_tokens }),
        },
        signal,
    );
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
                if (
                    error &&
                    typeof error.code !== "number" &&
                    error.code !== undefined
                )
                    return reject(error);
                resolve({ code: error?.code ?? 0, stdout, stderr });
            },
        );
    });

function buildTools({ store }) {
    const auth = githubAuth({ env });
    const graphql = graphqlClient({ auth, fetch });
    // Without GitHub credentials the tools still exist and say why they
    // cannot work, so the agent does not answer as if they were never offered.
    const github = [
        ...githubTools({ auth, fetch }),
        ...prTools({ auth, fetch, ask: chat }),
        ...projectTools({ auth, fetch }),
        ...subscriptionTools({
            store,
            graphql: (q, v) => graphql(q, v).then(unwrap),
        }),
    ].map((tool) =>
        auth.hasAuth()
            ? tool
            : { ...tool, run: async () => ({ error: GITHUB_MISSING }) },
    );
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

const GITHUB_MISSING = "GitHub token not configured";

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

/**
 * `task` behind a trigger that never runs it twice at once: a trigger during
 * a run starts one more run after it (a merge announced mid-sync still ends
 * with the clone at the latest main).
 */
export function rerunning(task) {
    let running = null;
    let again = false;
    const trigger = () => {
        if (running) {
            again = true;
            return running;
        }
        running = task().finally(() => {
            running = null;
            if (again) {
                again = false;
                trigger();
            }
        });
        return running;
    };
    return trigger;
}

// A request's role. Assist on someone else's message (`assistant` is the
// person who clicked it) gets the lower of the two roles, so neither borrows
// the other's rights.
const roleFor = ({ member, assistant }) =>
    assistant
        ? Math.min(roleOf(member), roleOf(assistant.member))
        : roleOf(member);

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
            // Long message-search limits fail fast instead of blocking a turn.
            rest: { rejectOnRateLimit: rejectSearchRateLimit },
        });

    const store = openSubscriptions(join(DATA_DIR, "subscriptions.db"));
    const { tools, auth, graphql } = buildTools({ store });
    const evidence = createEvidenceStore();
    const memberLimit = hourlyLimit(MEMBER_ANSWERS_PER_HOUR);
    const cache = readCache();
    // Threads Polli did not open where someone has had a full answer: later
    // replies there get full answers too, as with the old Polli's sessions.
    // ponytail: unbounded set of thread ids; prune if the process lives long
    // enough for that to matter.
    const sessions = new Set();
    const visuals = visualRenderers(
        mcpServer({ baseUrl: BASE_URL, apiKey: env.POLLINATIONS_API_KEY })(
            "visuals",
        ),
    );

    // A Components V2 DM ({message, fallback}); plain text when V2 fails for
    // any reason but closed DMs.
    const sendDmV2 = async (userId, { message, fallback }) => {
        try {
            return await client.users.send(userId, message);
        } catch (error) {
            if (error?.code === DMS_CLOSED) throw error;
            console.error("polli components DM failed:", describe(error));
            return client.users.send(userId, {
                content: fallback,
                allowedMentions: NO_PINGS,
            });
        }
    };

    // DM buttons on subscription messages: they act only for the person who
    // clicked, never for an id carried in the button.
    async function subscriptionButton(interaction) {
        const recipient = interaction.channel?.recipientId;
        if (
            interaction.guildId ||
            (recipient && recipient !== interaction.user.id)
        ) {
            await interaction.reply({
                content:
                    "These buttons only work for the person they were sent to.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const result = pressButton(
            interaction.customId,
            interaction.user.id,
            store,
        );
        const components = (interaction.message?.components ?? []).map(
            (c) => c.toJSON?.() ?? c,
        );
        try {
            if (!components.length) throw new Error("no components");
            await interaction.update({
                components: afterClick(
                    components,
                    interaction.customId,
                    result,
                ),
                flags: MessageFlags.IsComponentsV2,
                allowedMentions: NO_PINGS,
            });
        } catch {
            await interaction.reply({
                content: result.line,
                flags: MessageFlags.Ephemeral,
            });
        }
    }

    // The shared code clone: on start and whenever a merge is announced.
    const sync = rerunning(() =>
        syncRepo({
            repoDir: join(DATA_DIR, "repo"),
            run,
            url: GITHUB_REPO_URL,
            branch: "main",
        }).catch((error) =>
            console.error("polli repo sync failed:", describe(error)),
        ),
    );

    // Answers a batch of requests (usually one) in a thread or channel.
    // Returns the requests the agent deferred to a later turn.
    async function respond(request, turn, { base, trigger, inline = false }) {
        const { channel } = request;
        // One role per distinct person (the lowest any of their requests
        // carries); several people share member rights.
        const roles = new Map();
        const note = (r) =>
            roles.set(
                r.user.id,
                Math.min(roles.get(r.user.id) ?? ROLES.admin, roleFor(r)),
            );
        const rolesOf = () => sharedRole([...roles.values()]);
        for (const r of turn.batch) note(r);
        const assisted = () => turn.batch.some((r) => r.assistant);
        const first = request.sourceMessage;
        // An Assist by someone else never sees the author's earlier evidence.
        const replay = request.assistant
            ? []
            : evidence.replay(channel.id, request.user.id);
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

        const typing = setInterval(
            () => channel.sendTyping().catch(() => {}),
            8000,
        );
        channel.sendTyping().catch(() => {});
        let result;
        try {
            result = await converse({
                ask: askAgent,
                messages: [...system, ...base],
                current: [trigger],
                tools,
                cache,
                ctx,
                replay,
                guard,
                // Text written while working is private; a reaction-only
                // <polli_reply> in it is delivered at once. Each message
                // item is its own plan.
                onRound: async (items) => {
                    for (const item of items.filter(
                        (i) => i.type === "message",
                    ))
                        await workingReactions(answerText([item]), {
                            messages: batchMessages(),
                            channel,
                            send: async () => {},
                            react,
                            warn: console.error,
                        }).catch((error) =>
                            console.error(
                                "polli reaction failed:",
                                describe(error),
                            ),
                        );
                },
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
                        : [
                              { role: "system", content: modeChange(ctx.role) },
                              ...added,
                          ];
                },
            });
        } finally {
            clearInterval(typing);
        }
        evidence.record(
            channel.id,
            request.user.id,
            result.calls,
            result.outputs,
        );
        // The asker follows the issues and PRs their own turn engaged with.
        // A shared turn (several people, or Assist by someone else) never
        // subscribes anyone.
        if (ctx.scope === "caller" && !request.assistant && !request.user.bot)
            await autoSubscribe(
                { store, sendDm: sendDmV2 },
                {
                    userId: ctx.userId,
                    channelId: channel.id,
                    guildId: channel.guildId ?? null,
                },
                engagedIssues(result.calls, result.outputs),
            ).catch((error) =>
                console.error("polli auto-subscribe failed:", describe(error)),
            );

        let text = await answerOrRetry(result.text, {
            hasFiles: false,
            retry: async (prompt) =>
                finalText(
                    await askAgent(
                        [...result.input, { role: "user", content: prompt }],
                        [],
                    ),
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
                    ["create", "create_sub_issue"].includes(
                        parseJson(call.arguments)?.action,
                    )
                    ? parseJson(output)
                    : null;
            })
            .find((output) => output?.success && output?.issue_url);
        let issueLink;
        if (created) {
            const link = created.issue_number
                ? `[Issue #${created.issue_number}](<${created.issue_url}>)`
                : `[Issue](<${created.issue_url}>)`;
            if (!text.includes(created.issue_url)) {
                // A reply plan is JSON: the link goes out as its own message.
                if (text.trimStart().startsWith("<polli_reply>"))
                    issueLink = link;
                else text = `${text}\n\n${link}`;
            }
            evidence.clear(channel.id);
        }

        // Reply planning decides which messages get replies and reactions;
        // each body is rendered (tables, diagrams, math) and delivered.
        const authors = [...new Set(batchMessages().map((m) => m.author.id))];
        // Images the agent's render tools made go out with the first message,
        // even when the plan is reactions only.
        const rendered = [
            ...new Set(
                result.images.filter((url) => url.startsWith(MEDIA_HOST)),
            ),
        ].map((url, index) => ({
            attachment: url,
            name: `visual-${index + 1}.png`,
        }));
        const send = async (
            body,
            { replyTo, files = [], mentionAuthor = true },
        ) => {
            const split = splitImages(body);
            const hosted = [...new Set(split.images)].filter(
                (url) => !files.some((file) => file.attachment === url),
            );
            const visual = await renderVisuals(split.text, visuals);
            await deliver(
                channel,
                {
                    text: visual.text,
                    images: visual.images,
                    files: [
                        ...files,
                        ...hosted.map((url, index) => ({
                            attachment: url,
                            name: `visual-${files.length + index + 1}.png`,
                        })),
                    ],
                },
                {
                    replyTo,
                    allowedMentions: {
                        parse: [],
                        users: authors,
                        repliedUser: mentionAuthor,
                    },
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
                files: rendered,
                mentionAuthor: !inline,
                warn: console.error,
            });
        } catch (error) {
            if (!(error instanceof ReplyPlanError)) throw error;
            // The requesters are pinged, as the old Polli's failure notice did.
            await channel.send({
                content: `${authors.map((id) => `<@${id}>`).join(" ")} ${FORMAT_FAILED_TEXT}`,
                allowedMentions: { parse: [], users: authors },
                // A reply to the request when it is in this channel.
                ...(first.channelId === channel.id
                    ? {
                          reply: {
                              messageReference: first.id,
                              failIfNotExists: false,
                          },
                      }
                    : {}),
            });
            return turn.batch.slice(1);
        }
        if (issueLink)
            await channel.send({
                content: issueLink,
                allowedMentions: NO_PINGS,
            });
        if (
            created &&
            !inline &&
            turn.batch.length <= 1 &&
            !turn.waiting?.() &&
            channel.isThread?.()
        )
            await channel
                .setArchived(true)
                .catch((error) =>
                    console.error("polli archive failed:", describe(error)),
                );
        return turn.batch.filter((r) =>
            deferred.includes(String(r.sourceMessage.id)),
        );
    }

    // A thread's context: its title, the message it started from, its
    // history between the old Polli's markers, and the trigger on its own,
    // to go last. `content` replaces the trigger's own text (reply context,
    // or a placeholder when it has no words).
    async function threadContext(thread, request) {
        const trigger = request.sourceMessage;
        const asTrigger = {
            id: trigger.id,
            system: trigger.system,
            author: trigger.author,
            content: request.text,
            attachments: trigger.attachments,
            embeds: trigger.embeds,
        };
        // Discord's maximum, so HISTORY_LIMIT messages remain after the
        // trigger and later messages are left out.
        const [starter, history] = await Promise.all([
            thread.fetchStarterMessage().catch(() => null),
            thread.messages.fetch({ limit: 100 }),
        ]);
        const startedHere = starter?.id === trigger.id;
        // People's messages after the trigger are left out, so each reply
        // answers its own message; the bot's own replies are all kept.
        const beforeTrigger = (m) =>
            m.author.id === client.user.id || BigInt(m.id) < BigInt(trigger.id);
        const [title, ...rest] = chatMessages({
            threadName: thread.name,
            starter: starter && !startedHere ? starter : undefined,
            // A forum post's starter is also its first message: keep one.
            history: [...history.values()]
                .filter(
                    (m) =>
                        !m.system &&
                        m.id !== trigger.id &&
                        m.id !== starter?.id &&
                        beforeTrigger(m),
                )
                .slice(0, HISTORY_LIMIT)
                .reverse(),
            botId: client.user.id,
        });
        const opening = starter && !startedHere ? rest.slice(0, 1) : [];
        const past = rest.slice(opening.length);
        const markers = historyMarkers(past);
        return {
            base: [
                title,
                ...opening,
                ...(markers ? [markers.open, ...past, markers.close] : past),
            ],
            trigger: userMessage(
                asTrigger,
                client.user.id,
                startedHere ? " (THREAD STARTER MESSAGE)" : "",
            ),
        };
    }

    const batcher = createBatcher({
        run: async (request, turn) =>
            respond(
                request,
                turn,
                await threadContext(request.channel, request),
            ),
        canRead: (channel, user) =>
            channel
                .permissionsFor?.(user.id)
                ?.has(["ViewChannel", "ReadMessageHistory"]) ?? false,
        refreshHistory: async () => {},
        log: (error) => console.error("polli turn failed:", describe(error)),
    });

    // The words Polli answers: the message without its mentions of Polli,
    // with the message it replies to in front, or a placeholder when empty.
    async function triggerText(message) {
        const roles = [...message.mentions.roles.values()]
            .filter((role) => role.tags?.botId === client.user.id)
            .map((role) => role.id);
        const mention = new RegExp(
            `<@!?${client.user.id}>|<@&(?:${roles.join("|") || "-"})>`,
            "g",
        );
        const text = message.content.replaceAll(mention, "").trim();
        const inThread = Boolean(message.channel.isThread?.());
        const fetched = message.reference?.messageId
            ? await message.fetchReference().catch(() => null)
            : null;
        // Polli's own answer in this thread is already in the history.
        const replied =
            inThread &&
            fetched?.author.id === client.user.id &&
            fetched.channelId === message.channelId
                ? null
                : fetched;
        return (
            withReplyContext(text, replied, message.author) ||
            emptyText(extractMedia(message), inThread)
        );
    }

    const requestFor = async (message, channel, assistant, text) => {
        const media = extractMedia(message);
        return {
            channel,
            user: message.author,
            member: message.member,
            ...(assistant ? { assistant } : {}),
            sourceMessage: message,
            text: text ?? (await triggerText(message)),
            imageUrls: media.images,
            videoUrls: media.videos,
            fileUrls: media.files,
        };
    };

    // The person who asked (the Assist clicker, if any) pays the member limit.
    const limited = async (message, assistant) => {
        const user = assistant?.user ?? message.author;
        if (
            roleFor({ member: message.member, assistant }) > ROLES.member ||
            memberLimit(user.id)
        )
            return false;
        await message.reply({
            content: `You've reached Polli's limit of ${MEMBER_ANSWERS_PER_HOUR} answers an hour. Try again a bit later.`,
            allowedMentions: NO_PINGS,
        });
        return true;
    };

    // Answers `message`: in its thread, or in a new one opened from it.
    // Only mentions, replies and Assist count against the member limit; a
    // message that merely joins a busy thread's turn does not.
    async function open(message, assistant, { counted = true } = {}) {
        if (counted && (await limited(message, assistant))) return;
        if (message.channel.isThread()) {
            sessions.add(message.channel.id);
            await batcher.submit(
                await requestFor(message, message.channel, assistant),
            );
            return;
        }
        // The title comes from the request, the replied-to message included.
        const text = await triggerText(message);
        let thread;
        try {
            thread = await message.startThread({
                name: threadName(text.startsWith("[User ") ? "" : text),
                autoArchiveDuration: 60,
            });
        } catch (error) {
            console.error("polli thread failed:", describe(error));
            await message.reply({
                content:
                    error.code === 50013
                        ? "I don't have permission to create threads. Please grant me 'Create Public Threads'."
                        : "Couldn't create a thread. Please try again.",
                allowedMentions: NO_PINGS,
            });
            return;
        }
        await batcher.submit(
            await requestFor(message, thread, assistant, text),
        );
    }

    // A reply to Polli in a thread it did not open: a short, in-place answer
    // with the channel's recent messages for context and no ping.
    async function inlineAnswer(message) {
        const media = extractMedia(message);
        const text = inlineText(
            message.content,
            Boolean(
                media.images.length + media.videos.length + media.files.length,
            ),
        );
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
            {
                ...message,
                author: message.author,
                content: text,
                attachments: message.attachments,
                embeds: message.embeds,
            },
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
                    ...inlineHistory(
                        [...fetched.values()],
                        message.id,
                        identity,
                    ),
                ],
                trigger,
            });
        } catch (error) {
            console.error("polli inline failed:", describe(error));
            await message.reply({
                content: FAILURE_TEXT,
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
                const subscribing =
                    /\bsubscribe\s+(?:to\s+)?#?\d+/i.test(message.content) &&
                    !/unsubscribe/i.test(message.content);
                await message.reply({
                    content:
                        subscribing && !auth.hasAuth()
                            ? `Issue subscriptions are unavailable right now: ${GITHUB_MISSING}.`
                            : await handleDm(
                                  message.content,
                                  message.author.id,
                                  message.channel.id,
                                  { store, graphql },
                              ),
                    allowedMentions: NO_PINGS,
                });
                return;
            }
            // Discord suggests the bot's own role (@Polli) as often as the
            // bot itself; either one counts as a mention.
            const mentioned =
                !message.mentions.everyone &&
                (message.mentions.users.has(client.user.id) ||
                    message.mentions.roles.some(
                        (role) => role.tags?.botId === client.user.id,
                    ));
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
            // did not open and has had no full conversation in, it is
            // answered inline. While a turn runs, further messages in the
            // thread join it.
            const reply = await repliesToMe(message);
            if (
                reply &&
                channel.ownerId !== client.user.id &&
                !sessions.has(channel.id) &&
                !batcher.isBusy(channel.id)
            ) {
                if (!(await limited(message))) await inlineAnswer(message);
                return;
            }
            if (reply || batcher.isBusy(channel.id))
                await open(message, undefined, { counted: reply });
        } catch (error) {
            console.error("polli message failed:", describe(error));
        }
    });

    // Apps → Assist: treat any message as if its author had mentioned Polli.
    client.on(Events.InteractionCreate, async (interaction) => {
        if (
            interaction.isButton?.() &&
            interaction.customId.startsWith("sub:")
        ) {
            await subscriptionButton(interaction).catch((error) =>
                console.error("polli button failed:", describe(error)),
            );
            return;
        }
        if (!interaction.isMessageContextMenuCommand()) return;
        if (interaction.commandName !== "Assist") return;
        try {
            const target = interaction.targetMessage;
            if (!target.guild) {
                await interaction.reply({
                    content: "Assist works on server messages only.",
                    ephemeral: true,
                });
                return;
            }
            await interaction.deferReply({ ephemeral: true });
            await interaction.deleteReply();
            await open(
                target,
                interaction.user.id === target.author.id
                    ? undefined
                    : { user: interaction.user, member: interaction.member },
            );
        } catch (error) {
            console.error("polli assist failed:", describe(error));
        }
    });

    let stopNotifier = () => {};
    const nextStatus = statusPicker();
    const rotateStatus = (user) =>
        user.setPresence({
            activities: [
                {
                    name: "Custom Status",
                    type: ActivityType.Custom,
                    state: nextStatus(),
                },
            ],
        });

    // The sandbox deploy waits for this line in bot.log.
    client.once(Events.ClientReady, async (ready) => {
        console.log(
            `Polli online as ${ready.user.tag} in ${ready.guilds.cache.size} server(s)`,
        );
        await ready.application.commands
            .set([{ name: "Assist", type: ApplicationCommandType.Message }])
            .catch((error) =>
                console.error("polli command sync failed:", describe(error)),
            );
        rotateStatus(ready.user);
        setInterval(() => rotateStatus(ready.user), 60_000).unref();
        sync();
        if (auth.hasAuth())
            stopNotifier = startNotifier({
                store,
                graphql,
                ask: (messages, { signal } = {}) =>
                    chat(NOTIFIER_MODEL, messages, { signal }),
                discord: {
                    sendDm: (userId, text, number) =>
                        sendDmV2(userId, notificationMessage(text, number)),
                    // Only the subscriber is pinged; issue text may name anyone.
                    sendChannel: async (channelId, text, userId) =>
                        (await client.channels.fetch(channelId)).send({
                            content: text,
                            allowedMentions: {
                                parse: [],
                                users: userId ? [userId] : [],
                            },
                        }),
                },
            });
    });

    // A gateway error must not end the process.
    client.on(Events.Error, (error) =>
        console.error("polli client error:", describe(error)),
    );

    // Stops the notifier, closes the subscription store and leaves Discord.
    const stop = async () => {
        stopNotifier();
        store.close();
        await client.destroy();
    };
    if (injected) return Object.assign(client, { stop });
    for (const signal of ["SIGTERM", "SIGINT"])
        process.once(signal, () =>
            stop()
                .catch((error) =>
                    console.error("polli shutdown failed:", describe(error)),
                )
                .finally(() => process.exit(0)),
        );
    process.on("unhandledRejection", (error) =>
        console.error("polli unhandled rejection:", describe(error)),
    );
    return client.login(env.DISCORD_TOKEN);
}

if (import.meta.url === `file://${process.argv[1]}`) {
    console.log = stamp(console.log, "INFO");
    console.warn = stamp(console.warn, "WARN");
    console.error = stamp(console.error, "ERROR");
    await start();
}
