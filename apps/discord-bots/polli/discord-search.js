// discord_search: the old Polli's server search, run as the person who asked.
//
// Every read is gated twice: the bot and the asker must both hold ViewChannel
// and ReadMessageHistory on the channel. ctx.scope "public" (a batch of several
// people's messages) swaps the asker for @everyone and never exposes private
// threads. ctx provides guild, member, client, role, scope, channelId.
//
// Needs the Server Members privileged intent and GatewayIntentBits.GuildMembers
// for the `members` and `roles` actions (full member cache, member search).

import { ROLES } from "./tools.js";

const ACTIONS = [
    "messages",
    "members",
    "channels",
    "threads",
    "roles",
    "history",
    "context",
    "thread_history",
];

// discord-api-types ChannelType values.
const TYPE_NAMES = {
    0: "text",
    2: "voice",
    4: "category",
    5: "news",
    10: "news_thread",
    11: "public_thread",
    12: "private_thread",
    13: "stage_voice",
    15: "forum",
    16: "media",
};
const TYPE_IDS = {
    text: 0,
    voice: 2,
    category: 4,
    news: 5,
    stage: 13,
    forum: 15,
    media: 16,
};
const PRIVATE_THREAD = 12;
const SEARCH_RETRIES = 3;
// At most this many guild message searches run at once, as the old Polli
// allowed (SEARCH_CONCURRENCY): parallel tool calls share one rate limit.
const SEARCH_CONCURRENCY = 2;
let searching = 0;
const searchQueue = [];
async function oneOfFew(run) {
    while (searching >= SEARCH_CONCURRENCY)
        await new Promise((resolve) => searchQueue.push(resolve));
    searching++;
    try {
        return await run();
    } finally {
        searching--;
        searchQueue.shift()?.();
    }
}
const NOT_VERIFIED =
    "Unable to verify your Discord membership for this server.";

const MAX_SEARCH_WAIT_SECONDS = 30;

/** Resolves after `seconds`; rejects with the abort reason when `signal` fires. */
const sleep = (seconds, signal) =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(resolve, seconds * 1000);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(signal.reason);
            },
            { once: true },
        );
    });

/**
 * For the client's `rest.rejectOnRateLimit`. discord.js otherwise waits out a
 * 429 inside the REST queue, however long, so a search would block the turn;
 * rejecting hands the limit to searchMessages, which retries within 30 s.
 */
export const rejectSearchRateLimit = (data) =>
    data.route.endsWith("/messages/search");

// @discordjs/rest names these `RateLimitError[<route>]`.
const isRateLimit = (error) => String(error?.name).startsWith("RateLimitError");
const compareIds = (a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;

/** User, channel and role ids found in text as <@id>, <#id>, <@&id>. */
export function parseMentions(text) {
    const ids = (pattern) => [
        ...new Set([...text.matchAll(pattern)].map((match) => match[1])),
    ];
    return {
        userIds: ids(/<@!?(\d+)>/g),
        channelIds: ids(/<#(\d+)>/g),
        roleIds: ids(/<@&(\d+)>/g),
    };
}

// A snowflake (or supported mention) as a string; throws on anything else.
function snowflake(name, value, mention) {
    if (value === undefined || value === null) return null;
    const text =
        typeof value === "number" && Number.isSafeInteger(value)
            ? String(value)
            : value;
    const id =
        typeof text === "string"
            ? /^\d+$/.test(text)
                ? text
                : text.match(mention)?.[1]
            : undefined;
    if (!id || BigInt(id) <= 0n)
        throw new Error(
            `${name} must be a Discord snowflake or supported mention`,
        );
    return id;
}

const isInt = (value, min, max) =>
    Number.isInteger(value) && value >= min && value <= max;

const hasAll = (permissions) =>
    Boolean(
        permissions?.has("ViewChannel") &&
            permissions.has("ReadMessageHistory"),
    );

const messageRecord = (message, extra = {}) => ({
    id: message.id,
    content: message.content || "",
    author: message.author.username,
    author_id: message.author.id,
    timestamp: message.createdAt.toISOString(),
    jump_url: message.url,
    ...extra,
});

const denied = (error) => error?.status === 403 || error?.code === 50013;

export function discordSearchTool() {
    return {
        name: "discord_search",
        description: `Search Discord server - messages, members, channels, threads, roles.
Mentions like <@123>, <#456>, <@&789> are AUTO-PARSED to extract IDs.

ACTIONS:
- messages: Search message content (query required). Can search weeks/months back!
- members: Search by name/nickname, or filter by role
- channels: Search by name or type (text, voice, forum, etc.)
- threads: Search threads by name (includes archived)
- roles: Search roles
- roles with include_members=true: also list each role's members [admin]
- history: Recent messages from channel (no query needed)
- context: Messages around a specific message_id
- thread_history: Thread messages with pagination

EXAMPLES:
- "gemini discussion" -> finds all messages mentioning gemini
- "gemini in #dev" -> channel_name="dev", query="gemini"
- "files from @user" -> user_id from mention, has="file"
- "pinned messages" -> pinned=true
- "oldest first" -> sort_order="asc"
- "links to github" -> link_hostname="github.com"
- "pdf files" -> attachment_extension="pdf"
- "exclude bots" -> author_type="-bot"
- "messages mentioning @user" -> mentions="<@123>" (NOT user_id - that means author)
- "who pinged everyone" -> mention_everyone=true

Security: Results are filtered to channels the caller can read, including message history. Public-scope callers see only what @everyone can read; private threads are never exposed to them. Explicit unavailable channel names fail instead of widening to the guild. Message-search pagination uses offset; an empty indexed result does not prove that a message does not exist.`,
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ACTIONS,
                    description: "What to search",
                },
                query: {
                    type: "string",
                    description:
                        "Search text (required for messages). Mentions auto-parsed.",
                },
                channel_id: {
                    type: "string",
                    description: "Discord channel snowflake or <#mention>",
                },
                channel_name: {
                    type: "string",
                    description:
                        "Find channel by name (alternative to channel_id)",
                },
                user_id: {
                    type: "string",
                    description:
                        "Discord user snowflake or @mention; filters message author or member lookup",
                },
                role_id: {
                    type: "string",
                    description: "Discord role snowflake or @role mention",
                },
                role_name: { type: "string", description: "Find role by name" },
                message_id: {
                    type: "string",
                    description: "Target message snowflake for context action",
                },
                thread_id: {
                    type: "string",
                    description: "Target thread snowflake for thread_history",
                },
                channel_type: {
                    type: "string",
                    enum: [
                        "text",
                        "voice",
                        "forum",
                        "media",
                        "category",
                        "news",
                        "stage",
                    ],
                    description: "Filter channels by type",
                },
                has: {
                    type: "string",
                    enum: [
                        "link",
                        "embed",
                        "file",
                        "video",
                        "image",
                        "sound",
                        "sticker",
                        "poll",
                    ],
                    description: "Filter by attachment type",
                },
                before: {
                    type: "string",
                    pattern: "^[0-9]+$",
                    description: "Messages before this message snowflake",
                },
                after: {
                    type: "string",
                    pattern: "^[0-9]+$",
                    description: "Messages after this message snowflake",
                },
                top_n: {
                    type: "integer",
                    minimum: 1,
                    maximum: 25,
                    description:
                        "Required result count. Choose the smallest sufficient value; normally 3-10, maximum 25.",
                },
                sort_by: {
                    type: "string",
                    enum: ["timestamp", "relevance"],
                    description: "Sort by time (default) or relevance to query",
                },
                sort_order: {
                    type: "string",
                    enum: ["desc", "asc"],
                    description:
                        "desc=newest first (default), asc=oldest first",
                },
                author_type: {
                    type: "string",
                    enum: ["user", "bot", "webhook", "-bot"],
                    description: "Filter by author type. -bot excludes bots.",
                },
                pinned: {
                    type: "boolean",
                    description: "Filter to pinned messages only",
                },
                link_hostname: {
                    type: "string",
                    description:
                        "Filter by URL domain (e.g., 'github.com', 'youtube.com')",
                },
                attachment_extension: {
                    type: "string",
                    description:
                        "Filter by file type (e.g., 'pdf', 'png', 'txt')",
                },
                mentions: {
                    type: "string",
                    description:
                        "Find messages that MENTION this user (differs from user_id, which filters by who wrote the message). Accepts <@123> or a raw ID.",
                },
                mention_everyone: {
                    type: "boolean",
                    description:
                        "Filter to messages containing @everyone or @here.",
                },
                offset: {
                    type: "integer",
                    minimum: 0,
                    maximum: 9975,
                    description:
                        "Discord search offset for targeted follow-up retrieval",
                },
                include_archived: {
                    type: "boolean",
                    description: "Include archived threads (default true)",
                },
                include_members: {
                    type: "boolean",
                    description:
                        "Include member list for roles (default false)",
                },
            },
            required: ["action", "top_n"],
        },
        actions: Object.fromEntries(
            ACTIONS.map((name) => [name, ROLES.member]),
        ),
        run: search,
    };
}

async function search(args, ctx) {
    const {
        top_n: topN,
        offset = 0,
        include_archived: includeArchived = true,
        include_members: includeMembers = false,
        sort_by: sortBy = "timestamp",
        sort_order: sortOrder = "desc",
    } = args;
    if (!isInt(topN, 1, 25))
        return { error: "top_n must be an integer between 1 and 25" };
    if (!isInt(offset, 0, 9975))
        return { error: "offset must be an integer between 0 and 9975" };
    const action =
        typeof args.action === "string" ? args.action.toLowerCase() : "";
    if (!ACTIONS.includes(action))
        return { error: `action must be one of: ${ACTIONS.join(", ")}` };
    const { guild, client } = ctx;
    if (!guild) return { error: "Discord guild not available in context" };
    const isPublic = ctx.scope === "public";

    let channelId, userId, roleId, messageId, threadId, mentions;
    try {
        channelId = snowflake("channel_id", args.channel_id, /^<#(\d+)>$/);
        userId = snowflake("user_id", args.user_id, /^<@!?(\d+)>$/);
        roleId = snowflake("role_id", args.role_id, /^<@&(\d+)>$/);
        messageId = snowflake("message_id", args.message_id, /^(\d+)$/);
        threadId = snowflake("thread_id", args.thread_id, /^(\d+)$/);
        mentions = snowflake("mentions", args.mentions, /^<@!?(\d+)>$/);
        for (const name of ["before", "after"])
            if (
                args[name] !== undefined &&
                args[name] !== null &&
                !(
                    typeof args[name] === "string" &&
                    /^\d+$/.test(args[name]) &&
                    BigInt(args[name]) > 0n
                )
            )
                throw new Error(`${name} must be a positive message snowflake`);
    } catch (error) {
        return { error: error.message };
    }

    // The bot and the asker must both be able to read; public scope has no asker.
    const botMember = guild.members?.me;
    let member = isPublic ? null : ctx.member;
    if (!isPublic && !member && ctx.userId) {
        try {
            member = await guild.members.fetch(ctx.userId);
        } catch {
            member = null;
        }
    }
    if (!isPublic && !member) return { error: NOT_VERIFIED };

    const can = (channel, subject) => hasAll(channel.permissionsFor?.(subject));
    const botCan = (channel) => Boolean(botMember) && can(channel, botMember);
    const threadOk = (thread) => {
        if (isPublic) {
            const everyone = guild.roles?.everyone;
            return (
                thread.type !== PRIVATE_THREAD &&
                Boolean(everyone) &&
                can(thread, everyone)
            );
        }
        if (!can(thread, member)) return false;
        if (thread.type !== PRIVATE_THREAD) return true;
        return (
            Boolean(thread.permissionsFor(member).has("ManageThreads")) ||
            Boolean(thread.members?.cache?.has(member.id))
        );
    };
    const canView = (channel) => {
        if (channel.isThread?.()) return botCan(channel) && threadOk(channel);
        if (isPublic) {
            const everyone = guild.roles?.everyone;
            return (
                botCan(channel) && Boolean(everyone) && can(channel, everyone)
            );
        }
        return botCan(channel) && can(channel, member);
    };
    // Private-thread membership may not be cached; ask Discord for explicit targets.
    const verifyThread = async (thread) => {
        if (
            !isPublic &&
            thread.type === PRIVATE_THREAD &&
            !thread.members?.cache?.has(member.id)
        )
            await thread.members
                ?.fetch?.({ member: member.id, cache: true })
                .catch(() => {});
    };
    const fetchChannel = async (id) => {
        try {
            return (
                guild.channels.cache.get(id) ??
                (await client?.channels.fetch(id)) ??
                null
            );
        } catch {
            return null;
        }
    };
    const foreign = (channel) => channel.guild && channel.guild.id !== guild.id;

    const everything = [...guild.channels.cache.values()];
    const threadsCached = everything.filter((channel) => channel.isThread?.());
    const channelsCached = everything.filter(
        (channel) => !channel.isThread?.(),
    );
    const accessible = new Set(
        everything
            .filter((channel) => canView(channel))
            .map((channel) => channel.id),
    );

    let query = args.query;
    if (query) {
        // Deliberately not `mentions`: that parameter is one snowflake passed to the search API.
        const parsed = parseMentions(query);
        userId ??= parsed.userIds[0] ?? null;
        channelId ??= parsed.channelIds[0] ?? null;
        roleId ??= parsed.roleIds[0] ?? null;
    }
    const channelName = args.channel_name;
    if (channelName && !channelId)
        channelId = parseMentions(channelName).channelIds[0] ?? null;
    if (channelName && !channelId) {
        const found = channelsCached.find(
            (channel) =>
                channel.name
                    ?.toLowerCase()
                    .includes(channelName.toLowerCase()) && canView(channel),
        );
        if (!found)
            return {
                error: `Channel '${channelName}' was not found or is not accessible`,
            };
        channelId = found.id;
    }
    let target = null;
    if (channelId) {
        target = await fetchChannel(channelId);
        if (!target || foreign(target))
            return { error: `Channel ${channelId} not found` };
        if (target.isThread?.()) await verifyThread(target);
        if (!canView(target))
            return {
                error: "You don't have permission to access that channel",
            };
        accessible.add(target.id);
    }
    if (args.role_name && !roleId) {
        const role = [...guild.roles.cache.values()].find((candidate) =>
            candidate.name.toLowerCase().includes(args.role_name.toLowerCase()),
        );
        if (role) roleId = role.id;
    }
    if (action === "roles" && args.role_name && !query) query = args.role_name;

    switch (action) {
        case "messages":
            if (!query)
                return { error: "Query is required for message search" };
            return searchMessages({
                client,
                guild,
                signal: ctx.signal,
                args,
                query,
                channelId,
                userId,
                mentions,
                limit: topN,
                offset,
                accessible,
                sortBy,
                sortOrder,
            });
        case "members":
            if (isPublic)
                return {
                    error: "Member search is available only from Discord",
                };
            return searchMembers(guild, { query, userId, roleId, limit: topN });
        case "channels":
            return listChannels(channelsCached, canView, {
                query,
                type: args.channel_type,
                limit: topN,
            });
        case "threads":
            return listThreads(threadsCached, channelsCached, canView, {
                query,
                includeArchived,
                limit: topN,
            });
        case "roles":
            if (isPublic)
                return { error: "Role search is available only from Discord" };
            if (includeMembers && !(ctx.role >= ROLES.admin))
                return { error: "Role member expansion requires admin access" };
            return searchRoles(guild, { query, includeMembers, limit: topN });
        case "history": {
            let channel = target;
            if (!channel) {
                const id = ctx.channelId ?? ctx.channel?.id;
                channel = id ? await fetchChannel(String(id)) : null;
                if (!channel || foreign(channel))
                    return { error: `Channel ${id} not found` };
                if (channel.isThread?.()) await verifyThread(channel);
            }
            if (!canView(channel))
                return {
                    error: "You don't have permission to view that channel",
                };
            return channelHistory(channel, {
                limit: topN,
                before: args.before,
                after: args.after,
            });
        }
        case "context":
            if (!messageId)
                return { error: "message_id required for context action" };
            if (!channelId)
                return {
                    error: "channel_id or channel_name required for context action",
                };
            return messageContext(target, messageId, Math.min(topN >> 1, 10));
        default: {
            // thread_history
            if (!threadId)
                return {
                    error: "thread_id required for thread_history action",
                };
            const thread = await fetchChannel(threadId);
            if (!thread || foreign(thread))
                return { error: `Thread ${threadId} not found` };
            if (!thread.isThread?.())
                return { error: `Channel ${threadId} is not a thread` };
            await verifyThread(thread);
            if (!canView(thread))
                return {
                    error: "You don't have permission to view that thread",
                };
            return threadHistory(thread, {
                limit: topN,
                before: args.before,
                oldestFirst: sortOrder === "asc",
            });
        }
    }
}

async function searchMessages({
    client,
    guild,
    signal,
    args,
    query,
    channelId,
    userId,
    mentions,
    limit,
    offset,
    accessible,
    sortBy,
    sortOrder,
}) {
    const params = new URLSearchParams({ content: query.slice(0, 1024) });
    const set = (key, value) => {
        if (value !== undefined && value !== null && value !== "")
            params.set(key, String(value));
    };
    set("channel_id", channelId);
    set("author_id", userId);
    set("author_type", args.author_type);
    set("mentions", mentions);
    set("mention_everyone", args.mention_everyone);
    set("has", args.has);
    set("pinned", args.pinned);
    set("max_id", args.before);
    set("min_id", args.after);
    set("sort_by", sortBy);
    set("sort_order", sortOrder);
    set("link_hostname", args.link_hostname);
    set("attachment_extension", args.attachment_extension);
    set("limit", Math.min(limit, 25));
    if (offset) set("offset", Math.min(offset, 9975));
    params.set("include_nsfw", "false");
    for (let attempt = 0; attempt < SEARCH_RETRIES; attempt++) {
        let data;
        try {
            data = await oneOfFew(() =>
                client.rest.get(`/guilds/${guild.id}/messages/search`, {
                    query: params,
                    signal,
                }),
            );
        } catch (error) {
            // Cancellation of the turn is not a search failure.
            if (signal?.aborted) throw error;
            if (denied(error))
                return {
                    error: "Bot doesn't have permission to search messages in this guild",
                };
            const wait =
                (error?.retryAfter ?? error?.timeToReset ?? 2000) / 1000;
            if (
                isRateLimit(error) &&
                attempt < SEARCH_RETRIES - 1 &&
                wait <= MAX_SEARCH_WAIT_SECONDS
            ) {
                await sleep(wait, signal);
                continue;
            }
            return {
                error: "Discord search is temporarily unavailable; retry shortly.",
            };
        }
        // 202: the guild's index is not ready yet.
        if (
            data &&
            !Array.isArray(data.messages) &&
            typeof data.retry_after === "number"
        ) {
            if (
                attempt < SEARCH_RETRIES - 1 &&
                data.retry_after >= 0 &&
                data.retry_after <= MAX_SEARCH_WAIT_SECONDS
            ) {
                await sleep(data.retry_after, signal);
                continue;
            }
            return {
                error: "Discord search is temporarily unavailable; retry shortly.",
            };
        }
        if (!Array.isArray(data?.messages))
            return { error: "Discord search returned an invalid response." };
        // Post-filter: never trust the guild-wide result for what the asker may read.
        const messages = data.messages
            .flat()
            .filter((message) => accessible.has(String(message.channel_id)))
            .map((message) => ({
                id: message.id,
                content: message.content ?? "",
                author: message.author?.username ?? "Unknown",
                author_id: message.author?.id,
                channel_id: message.channel_id,
                timestamp: message.timestamp,
                attachments: (message.attachments ?? []).length,
                embeds: (message.embeds ?? []).length,
                jump_url: `https://discord.com/channels/${guild.id}/${message.channel_id}/${message.id}`,
            }));
        return {
            success: true,
            returned: messages.length,
            // Filtered pages: the upstream total says nothing about what is readable.
            has_more: null,
            messages,
            scope: { guild_id: guild.id, channel_id: channelId ?? null },
            ...(messages.length
                ? {}
                : {
                      note: "No accessible indexed matches were returned for these filters. This is not proof that a message does not exist; recent messages may not be indexed yet. Verify the channel/thread and use bounded history for recent messages.",
                  }),
        };
    }
    return { error: "Search failed after retries" };
}

// The complete member list needs every member cached (privileged intent).
async function ensureMembers(guild) {
    if (guild.members.cache.size >= guild.memberCount) return null;
    try {
        await guild.members.fetch();
    } catch {
        return {
            error: "Unable to retrieve the complete member list for this server.",
        };
    }
    return guild.members.cache.size >= guild.memberCount
        ? null
        : {
              error: "Unable to retrieve the complete member list for this server.",
          };
}

const memberRecord = (member) => ({
    id: member.id,
    username: member.user.username,
    display_name: member.displayName,
    nickname: member.nickname ?? null,
    roles: [...member.roles.cache.values()]
        .filter((role) => role.name !== "@everyone")
        .map((role) => role.name),
    joined_at: member.joinedAt ? member.joinedAt.toISOString() : null,
    is_bot: Boolean(member.user.bot),
});

async function searchMembers(guild, { query, userId, roleId, limit }) {
    try {
        let members;
        let total = 0;
        if (userId) {
            let member = guild.members.cache.get(userId);
            try {
                member ??= await guild.members.fetch(userId);
            } catch (error) {
                if (error?.status !== 404 && error?.code !== 10007) throw error;
                return {
                    success: true,
                    returned: 0,
                    total: 0,
                    members: [],
                    note: `User ${userId} not found in this server`,
                };
            }
            members = [member];
            total = 1;
        } else if (query) {
            if (roleId) {
                const cacheError = await ensureMembers(guild);
                if (cacheError) return cacheError;
                const needle = query.toLowerCase();
                members = [...guild.members.cache.values()]
                    .filter(
                        (member) =>
                            member.roles.cache.has(roleId) &&
                            member.user.username.toLowerCase().includes(needle),
                    )
                    .slice(0, limit);
            } else {
                members = [
                    ...(await guild.members.search({ query, limit })).values(),
                ];
            }
            total = null;
        } else {
            const cacheError = await ensureMembers(guild);
            if (cacheError) return cacheError;
            if (roleId) {
                const role = guild.roles.cache.get(roleId);
                if (!role) return { error: `Role ${roleId} not found` };
                const all = [...role.members.values()];
                total = all.length;
                members = all.slice(0, limit);
            } else {
                const all = [...guild.members.cache.values()];
                total = all.length;
                members = all.slice(0, limit);
            }
        }
        return {
            success: true,
            returned: members.length,
            total,
            members: members.map(memberRecord),
        };
    } catch {
        return { error: "Member search failed unexpectedly." };
    }
}

function listChannels(channels, canView, { query, type, limit }) {
    let found = channels.filter(canView);
    if (type && type.toLowerCase() in TYPE_IDS)
        found = found.filter(
            (channel) => channel.type === TYPE_IDS[type.toLowerCase()],
        );
    if (query)
        found = found.filter((channel) =>
            channel.name.toLowerCase().includes(query.toLowerCase()),
        );
    found = found.slice(0, limit);
    return {
        success: true,
        count: found.length,
        channels: found.map((channel) => ({
            id: channel.id,
            name: channel.name,
            type: TYPE_NAMES[channel.type] ?? String(channel.type),
            category: channel.parent?.name ?? null,
            position: channel.position ?? channel.rawPosition,
            mention: `<#${channel.id}>`,
        })),
    };
}

async function listThreads(
    active,
    channels,
    canView,
    { query, includeArchived, limit },
) {
    try {
        const threads = new Map();
        for (const thread of active)
            if (canView(thread)) threads.set(thread.id, thread);
        if (includeArchived)
            for (const channel of channels) {
                // Text channels only, like the old Polli.
                if (channel.type !== TYPE_IDS.text || !canView(channel))
                    continue;
                try {
                    const archived = await channel.threads.fetchArchived({
                        limit: 50,
                    });
                    for (const thread of archived.threads.values())
                        if (!threads.has(thread.id) && canView(thread))
                            threads.set(thread.id, thread);
                } catch {
                    // A channel whose archive cannot be read is skipped.
                }
            }
        let found = [...threads.values()];
        if (query)
            found = found.filter((thread) =>
                thread.name.toLowerCase().includes(query.toLowerCase()),
            );
        found = found.slice(0, limit);
        return {
            success: true,
            count: found.length,
            threads: found.map((thread) => ({
                id: thread.id,
                name: thread.name,
                parent_channel: thread.parent?.name ?? null,
                owner_id: thread.ownerId ?? null,
                archived: Boolean(thread.archived),
                locked: Boolean(thread.locked),
                reported_message_count: thread.messageCount,
                member_count: thread.memberCount,
                created_at: thread.createdAt
                    ? thread.createdAt.toISOString()
                    : null,
                jump_url: thread.url,
            })),
        };
    } catch {
        return { error: "Thread search failed unexpectedly." };
    }
}

async function searchRoles(guild, { query, includeMembers, limit }) {
    try {
        const cacheError = await ensureMembers(guild);
        if (cacheError) return cacheError;
        let roles = [...guild.roles.cache.values()].sort(
            (a, b) => a.position - b.position,
        );
        if (query)
            roles = roles.filter((role) =>
                role.name.toLowerCase().includes(query.toLowerCase()),
            );
        roles = roles.filter((role) => role.name !== "@everyone");
        const total = roles.length;
        return {
            success: true,
            returned: Math.min(total, limit),
            total,
            roles: roles.slice(0, limit).map((role) => ({
                id: role.id,
                name: role.name,
                color: role.hexColor,
                position: role.position,
                mentionable: role.mentionable,
                member_count: role.members.size,
                mention: `<@&${role.id}>`,
                ...(includeMembers
                    ? {
                          members: [...role.members.values()]
                              .slice(0, 20)
                              .map((member) => ({
                                  id: member.id,
                                  name: member.displayName,
                              })),
                      }
                    : {}),
            })),
        };
    } catch {
        return { error: "Role search failed unexpectedly." };
    }
}

const failRead = (error, label, what) =>
    denied(error)
        ? { error: `No permission to read ${what}` }
        : { error: `${label} failed unexpectedly.` };

async function channelHistory(channel, { limit, before, after }) {
    try {
        const page = await channel.messages.fetch({
            limit: Math.min(limit, 100),
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
        });
        // discord.py yields oldest first when paging forward from `after`.
        const sign = after && !before ? 1 : -1;
        const messages = [...page.values()]
            .sort((a, b) => sign * compareIds(a.id, b.id))
            .map((message) =>
                messageRecord(message, {
                    attachments: message.attachments.size,
                    embeds: message.embeds.length,
                }),
            );
        return {
            success: true,
            channel: channel.name,
            channel_id: channel.id,
            count: messages.length,
            messages,
            has_more: messages.length === Math.min(limit, 100),
            oldest_id: messages.at(-1)?.id ?? null,
        };
    } catch (error) {
        return failRead(error, "Channel history", `channel #${channel.name}`);
    }
}

async function messageContext(channel, messageId, count) {
    try {
        let target;
        try {
            target = await channel.messages.fetch(messageId);
        } catch (error) {
            if (error?.status === 404 || error?.code === 10008)
                return { error: `Message ${messageId} not found` };
            throw error;
        }
        const around = async (direction) =>
            count
                ? [
                      ...(
                          await channel.messages.fetch({
                              limit: count,
                              [direction]: messageId,
                          })
                      ).values(),
                  ].sort((a, b) => compareIds(a.id, b.id))
                : [];
        return {
            success: true,
            channel: channel.name,
            before: (await around("before")).map((message) =>
                messageRecord(message),
            ),
            target: messageRecord(target),
            after: (await around("after")).map((message) =>
                messageRecord(message),
            ),
        };
    } catch (error) {
        return failRead(error, "Message context", `channel #${channel.name}`);
    }
}

async function threadHistory(thread, { limit, before, oldestFirst }) {
    try {
        const size = Math.min(limit, 100);
        // The API pages oldest-first only from the start, so `before` is applied after.
        const page = await thread.messages.fetch({
            limit: size,
            ...(oldestFirst ? { after: "0" } : before ? { before } : {}),
        });
        const sign = oldestFirst ? 1 : -1;
        const fetched = [...page.values()]
            .filter(
                (message) =>
                    !(oldestFirst && before) ||
                    compareIds(message.id, before) < 0,
            )
            .sort((a, b) => sign * compareIds(a.id, b.id));
        const participants = new Map();
        const messages = fetched.map((message) => {
            if (!participants.has(message.author.id))
                participants.set(message.author.id, message.author.username);
            return messageRecord(message, {
                attachments: message.attachments.size,
            });
        });
        return {
            success: true,
            thread_name: thread.name,
            thread_id: thread.id,
            parent_channel: thread.parent?.name ?? null,
            owner_id: thread.ownerId ?? null,
            created_at: thread.createdAt
                ? thread.createdAt.toISOString()
                : null,
            archived: Boolean(thread.archived),
            locked: Boolean(thread.locked),
            reported_message_count: thread.messageCount,
            participants: [...participants.values()],
            participant_count: participants.size,
            retrieved_message_count: messages.length,
            messages,
            has_more: oldestFirst ? null : messages.length === size,
            oldest_id:
                messages.length && !oldestFirst ? messages.at(-1).id : null,
            note:
                messages.length && oldestFirst
                    ? "Results are oldest first. This page establishes a lower bound; no older-page cursor is provided."
                    : messages.length === size && messages.length
                      ? `Retrieved ${messages.length} messages. Use before=${messages.at(-1).id} to get older messages.`
                      : null,
        };
    } catch (error) {
        return failRead(error, "Thread history", `thread '${thread.name}'`);
    }
}
