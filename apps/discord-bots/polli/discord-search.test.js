import assert from "node:assert/strict";
import test from "node:test";
import { REST } from "discord.js";
import {
    discordSearchTool,
    parseMentions,
    rejectSearchRateLimit,
} from "./discord-search.js";
import { forRole, ROLES } from "./tools.js";

const tool = discordSearchTool();

// discord.js-shaped fakes. `deny` lists permission names a subject lacks.
const perms = (deny = []) => ({ has: (flag) => !deny.includes(flag) });
const TEXT = 0;
const PRIVATE_THREAD = 12;
const PUBLIC_THREAD = 11;

const channel = (id, name, { deny = () => [], type = TEXT, ...rest } = {}) => ({
    id,
    name,
    type,
    isThread: () => false,
    permissionsFor: (subject) => perms(deny(subject)),
    ...rest,
});
const thread = (
    id,
    {
        private: priv = false,
        members = [],
        deny = () => [],
        guild,
        manage = false,
    } = {},
) => ({
    id,
    name: `thread-${id}`,
    type: priv ? PRIVATE_THREAD : PUBLIC_THREAD,
    isThread: () => true,
    guild,
    members: { cache: new Map(members.map((m) => [m.id, m])) },
    permissionsFor: (subject) =>
        perms([...deny(subject), ...(manage ? [] : ["ManageThreads"])]),
    messages: { fetch: async () => new Map() },
});

const bot = { id: "bot" };
const everyone = { id: "everyone", name: "@everyone" };
const asker = { id: "1" };

function setup({
    channels = [],
    fetched = {},
    rest,
    member = asker,
    scope,
    role = ROLES.member,
    me = bot,
    extra = {},
} = {}) {
    const calls = [];
    const guild = {
        id: "g1",
        memberCount: 0,
        members: { me, cache: new Map(), fetch: async () => new Map() },
        roles: { everyone, cache: new Map() },
        channels: { cache: new Map(channels.map((c) => [c.id, c])) },
        ...extra,
    };
    const client = {
        channels: {
            fetch: async (id) => {
                if (fetched[id]) return fetched[id];
                throw Object.assign(new Error("Unknown Channel"), {
                    status: 404,
                });
            },
        },
        rest: {
            get: async (route, options) => {
                calls.push({ route, options });
                return rest ? rest(route, options) : { messages: [] };
            },
        },
    };
    return {
        calls,
        ctx: {
            guild,
            client,
            member,
            scope,
            role,
            userId: "1",
            channelId: "10",
        },
    };
}
const run = (args, env) => tool.run({ top_n: 5, ...args }, env.ctx);

// Everyone and the bot except a named subject.
const hiddenFrom =
    (...ids) =>
    (subject) =>
        ids.includes(subject.id) ? ["ViewChannel"] : [];
const noHistoryFor =
    (...ids) =>
    (subject) =>
        ids.includes(subject.id) ? ["ReadMessageHistory"] : [];

test("tool shape: name, required args, every action offered to members", () => {
    assert.equal(tool.name, "discord_search");
    assert.deepEqual(tool.parameters.required, ["action", "top_n"]);
    assert.deepEqual(
        Object.keys(tool.actions),
        tool.parameters.properties.action.enum,
    );
});

test("mentions are parsed into ids", () => {
    assert.deepEqual(parseMentions("<@1> <@!2> <#3> <@&4> <@1>"), {
        userIds: ["1", "2"],
        channelIds: ["3"],
        roleIds: ["4"],
    });
});

test("invalid ids, dates, offset, top_n and action fail at the boundary", async () => {
    const env = setup();
    for (const args of [
        { channel_id: "nope" },
        { channel_id: "12junk" },
        { user_id: "0" },
        { before: "not-a-snowflake" },
        { offset: -1 },
        { top_n: 26 },
        { top_n: true },
        { action: "nope" },
    ])
        assert.ok(
            (await run({ action: "messages", query: "x", ...args }, env)).error,
            JSON.stringify(args),
        );
    assert.equal(env.calls.length, 0);
});

test("message search is post-filtered to channels the asker can read", async () => {
    const open = channel("10", "open");
    const hidden = channel("20", "hidden", { deny: hiddenFrom("1") });
    const env = setup({
        channels: [open, hidden],
        rest: () => ({
            messages: [
                [
                    {
                        id: "1",
                        channel_id: "10",
                        content: "public",
                        author: { id: "7", username: "a" },
                    },
                    {
                        id: "2",
                        channel_id: "20",
                        content: "secret",
                        author: { id: "7", username: "a" },
                    },
                ],
            ],
        }),
    });
    const result = await run({ action: "messages", query: "hello" }, env);
    assert.deepEqual(
        result.messages.map((m) => m.content),
        ["public"],
    );
    assert.equal(result.has_more, null);
    assert.equal(
        result.messages[0].jump_url,
        "https://discord.com/channels/g1/10/1",
    );
});

test("message search drops channels the bot itself cannot read", async () => {
    const env = setup({
        channels: [channel("20", "botblind", { deny: hiddenFrom("bot") })],
        rest: () => ({
            messages: [[{ id: "2", channel_id: "20", content: "x" }]],
        }),
    });
    const result = await run({ action: "messages", query: "x" }, env);
    assert.equal(result.returned, 0);
    assert.match(result.note, /not proof/);
});

test("message search requires ReadMessageHistory, not just ViewChannel", async () => {
    const env = setup({
        channels: [channel("20", "nohist", { deny: noHistoryFor("1") })],
        rest: () => ({
            messages: [[{ id: "2", channel_id: "20", content: "x" }]],
        }),
    });
    assert.equal(
        (await run({ action: "messages", query: "x" }, env)).returned,
        0,
    );
});

test("public scope searches only what @everyone can read, even for a privileged asker", async () => {
    const open = channel("10", "open");
    const staff = channel("20", "staff", { deny: hiddenFrom("everyone") });
    const rest = () => ({
        messages: [
            [
                { id: "1", channel_id: "10", content: "public" },
                { id: "2", channel_id: "20", content: "staff" },
            ],
        ],
    });
    const publicEnv = setup({
        channels: [open, staff],
        rest,
        scope: "public",
        role: ROLES.admin,
    });
    assert.deepEqual(
        (await run({ action: "messages", query: "x" }, publicEnv)).messages.map(
            (m) => m.id,
        ),
        ["1"],
    );
    const callerEnv = setup({
        channels: [open, staff],
        rest,
        role: ROLES.admin,
    });
    assert.equal(
        (await run({ action: "messages", query: "x" }, callerEnv)).returned,
        2,
    );
});

test("public scope refuses an explicit channel the asker could read", async () => {
    const staff = channel("20", "staff", { deny: hiddenFrom("everyone") });
    const env = setup({ channels: [staff], scope: "public" });
    const result = await run(
        { action: "messages", query: "x", channel_id: "20" },
        env,
    );
    assert.match(result.error, /permission/);
    assert.equal(env.calls.length, 0);
});

test("public scope blocks members and roles", async () => {
    const env = setup({ scope: "public" });
    assert.match(
        (await run({ action: "members" }, env)).error,
        /only from Discord/,
    );
    assert.match(
        (await run({ action: "roles" }, env)).error,
        /only from Discord/,
    );
});

test("an explicit channel name that does not resolve never searches the guild", async () => {
    const env = setup({ channels: [channel("10", "general")] });
    const result = await run(
        { action: "messages", query: "x", channel_name: "missing" },
        env,
    );
    assert.match(result.error, /not found or is not accessible/);
    assert.equal(env.calls.length, 0);
});

test("a channel name resolves only to channels the asker can view", async () => {
    const env = setup({
        channels: [
            channel("20", "secret-dev", { deny: hiddenFrom("1") }),
            channel("10", "dev"),
        ],
    });
    await run({ action: "messages", query: "x", channel_name: "dev" }, env);
    assert.equal(env.calls[0].options.query.get("channel_id"), "10");
});

test("explicit channel the asker cannot view fails before searching", async () => {
    const env = setup({
        channels: [channel("20", "secret", { deny: hiddenFrom("1") })],
    });
    const result = await run(
        { action: "messages", query: "x", channel_id: "20" },
        env,
    );
    assert.match(result.error, /permission/);
    assert.equal(env.calls.length, 0);
});

test("missing bot member fails closed", async () => {
    const env = setup({ channels: [channel("10", "public")], me: null });
    const result = await run(
        { action: "messages", query: "x", channel_id: "10" },
        env,
    );
    assert.match(result.error, /permission/);
    assert.equal(env.calls.length, 0);
});

test("an unverifiable requester is denied before any helper runs", async () => {
    const t = thread("55");
    const env = setup({ member: null, fetched: { 55: t } });
    env.ctx.guild.members.fetch = async () => {
        throw new Error("missing");
    };
    assert.equal(
        (await run({ action: "thread_history", thread_id: "55" }, env)).error,
        "Unable to verify your Discord membership for this server.",
    );
    assert.equal(
        (await run({ action: "roles" }, env)).error,
        "Unable to verify your Discord membership for this server.",
    );
});

test("an authorized channel fetched from Discord is in the post-filter scope", async () => {
    const archived = channel("10", "archived");
    const env = setup({
        fetched: { 10: archived },
        rest: () => ({
            messages: [[{ id: "1", channel_id: "10", content: "kept" }]],
        }),
    });
    const result = await run(
        { action: "messages", query: "x", channel_id: "10" },
        env,
    );
    assert.deepEqual(
        result.messages.map((m) => m.content),
        ["kept"],
    );
});

test("a channel from another guild is not found", async () => {
    const foreign = { ...channel("10", "foreign"), guild: { id: "other" } };
    const env = setup({ fetched: { 10: foreign } });
    assert.match(
        (await run({ action: "messages", query: "x", channel_id: "10" }, env))
            .error,
        /not found/,
    );
});

test("private threads need membership or ManageThreads", async () => {
    const env = setup({
        fetched: { 55: thread("55", { private: true, members: [] }) },
    });
    assert.match(
        (await run({ action: "thread_history", thread_id: "55" }, env)).error,
        /permission/,
    );
    const member = setup({
        fetched: { 55: thread("55", { private: true, members: [asker] }) },
    });
    assert.equal(
        (await run({ action: "thread_history", thread_id: "55" }, member))
            .success,
        true,
    );
    const mod = setup({
        fetched: { 55: thread("55", { private: true, manage: true }) },
    });
    assert.equal(
        (await run({ action: "thread_history", thread_id: "55" }, mod)).success,
        true,
    );
});

test("private-thread membership missing from the cache is asked of Discord", async () => {
    const t = thread("55", { private: true });
    t.members.fetch = async ({ member }) => {
        t.members.cache.set(member, { id: member });
    };
    const env = setup({ fetched: { 55: t } });
    assert.equal(
        (await run({ action: "thread_history", thread_id: "55" }, env)).success,
        true,
    );
});

test("private threads are never exposed in public scope, members or not", async () => {
    const t = thread("55", { private: true, members: [asker], manage: true });
    const env = setup({ fetched: { 55: t }, scope: "public" });
    assert.match(
        (await run({ action: "thread_history", thread_id: "55" }, env)).error,
        /permission/,
    );
});

test("a thread needs ReadMessageHistory for the asker", async () => {
    const t = thread("55", { deny: noHistoryFor("1") });
    const env = setup({ fetched: { 55: t } });
    assert.match(
        (await run({ action: "thread_history", thread_id: "55" }, env)).error,
        /permission/,
    );
});

test("a thread from another guild is not found; a non-thread is rejected", async () => {
    const env = setup({
        fetched: {
            56: thread("56", { guild: { id: "other" } }),
            10: channel("10", "plain"),
        },
    });
    assert.match(
        (await run({ action: "thread_history", thread_id: "56" }, env)).error,
        /not found/,
    );
    assert.match(
        (await run({ action: "thread_history", thread_id: "10" }, env)).error,
        /not a thread/,
    );
});

test("history requires ReadMessageHistory and defaults to the current channel", async () => {
    const hidden = setup({
        channels: [channel("10", "private", { deny: noHistoryFor("1") })],
    });
    assert.match(
        (await run({ action: "history" }, hidden)).error,
        /permission/,
    );
    const msg = {
        id: "5",
        content: "hi",
        author: { id: "9", username: "u" },
        createdAt: new Date(0),
        url: "u",
        attachments: new Map(),
        embeds: [],
    };
    const open = channel("10", "open", {
        messages: { fetch: async () => new Map([["5", msg]]) },
    });
    const env = setup({ channels: [open] });
    const result = await run({ action: "history" }, env);
    assert.equal(result.messages[0].content, "hi");
    assert.equal(result.oldest_id, "5");
});

test("context fetches around a message only in a viewable channel", async () => {
    const mk = (id) => ({
        id,
        content: id,
        author: { id: "9", username: "u" },
        createdAt: new Date(0),
        url: "u",
    });
    const open = channel("10", "open", {
        messages: {
            fetch: async (arg) =>
                typeof arg === "string"
                    ? mk(arg)
                    : new Map(
                          (arg.before ? ["3", "4"] : ["6", "7"]).map((id) => [
                              id,
                              mk(id),
                          ]),
                      ),
        },
    });
    const env = setup({ channels: [open] });
    const result = await run(
        { action: "context", channel_id: "10", message_id: "5", top_n: 4 },
        env,
    );
    assert.deepEqual(
        result.before.map((m) => m.id),
        ["3", "4"],
    );
    assert.equal(result.target.id, "5");
    assert.deepEqual(
        result.after.map((m) => m.id),
        ["6", "7"],
    );
    const hidden = setup({
        channels: [channel("10", "x", { deny: hiddenFrom("1") })],
    });
    assert.match(
        (
            await run(
                { action: "context", channel_id: "10", message_id: "5" },
                hidden,
            )
        ).error,
        /permission/,
    );
});

test("channels and threads listings only include what the asker can see", async () => {
    const open = channel("10", "open", { position: 1 });
    const hidden = channel("20", "hidden", { deny: hiddenFrom("1") });
    const pub = thread("30");
    const priv = thread("31", { private: true });
    const env = setup({ channels: [open, hidden, pub, priv] });
    assert.deepEqual(
        (await run({ action: "channels" }, env)).channels.map((c) => c.id),
        ["10"],
    );
    assert.deepEqual(
        (
            await run({ action: "threads", include_archived: false }, env)
        ).threads.map((t) => t.id),
        ["30"],
    );
});

test("archived threads are listed through viewable parents only", async () => {
    const archived = { ...thread("40"), archived: true };
    const parent = channel("10", "open", {
        threads: {
            fetchArchived: async () => ({
                threads: new Map([["40", archived]]),
            }),
        },
    });
    const blind = channel("11", "blind", {
        deny: hiddenFrom("1"),
        threads: {
            fetchArchived: async () => assert.fail("hidden parent was read"),
        },
    });
    const env = setup({ channels: [parent, blind] });
    assert.deepEqual(
        (await run({ action: "threads" }, env)).threads.map((t) => t.id),
        ["40"],
    );
});

const person = (id, name, roles) => ({
    id,
    user: { username: name, bot: false },
    displayName: name,
    nickname: null,
    joinedAt: null,
    roles: { cache: new Map(roles.map((r) => [r.id, r])) },
});

test("members: name and role filters combine over the complete cache", async () => {
    const wanted = { id: "9", name: "wanted" };
    const everyoneRole = { id: "0", name: "@everyone" };
    const anna = person("1", "anna", [everyoneRole, wanted]);
    const annb = person("2", "annb", [everyoneRole]);
    const env = setup();
    env.ctx.guild.memberCount = 2;
    env.ctx.guild.members.cache = new Map([
        ["1", anna],
        ["2", annb],
    ]);
    env.ctx.guild.members.search = async () =>
        assert.fail("limited name page used");
    const result = await run(
        { action: "members", query: "ann", role_id: "9" },
        env,
    );
    assert.deepEqual(
        result.members.map((m) => m.id),
        ["1"],
    );
    assert.equal(result.total, null);
    assert.deepEqual(result.members[0].roles, ["wanted"]);
});

test("members: an incomplete cache is not reported as complete", async () => {
    const env = setup();
    env.ctx.guild.memberCount = 5;
    assert.match(
        (await run({ action: "members" }, env)).error,
        /complete member list/,
    );
});

test("members: a limited name search claims no total", async () => {
    const env = setup();
    env.ctx.guild.members.search = async () => new Map();
    const result = await run({ action: "members", query: "x" }, env);
    assert.equal(result.total, null);
    assert.equal(result.returned, 0);
});

test("roles: role_name filters; member expansion is admin-only", async () => {
    const role = {
        id: "9",
        name: "Moderator",
        hexColor: "#0000ff",
        position: 1,
        mentionable: true,
        members: new Map([["1", person("1", "anna", [])]]),
    };
    const make = (r) => {
        const env = setup({ role: r });
        env.ctx.guild.roles.cache = new Map([
            [
                "0",
                { id: "0", name: "@everyone", position: 0, members: new Map() },
            ],
            ["9", role],
        ]);
        return env;
    };
    const result = await run(
        { action: "roles", role_name: "mod" },
        make(ROLES.member),
    );
    assert.deepEqual(
        result.roles.map((r) => r.id),
        ["9"],
    );
    assert.match(
        (
            await run(
                { action: "roles", include_members: true },
                make(ROLES.collaborator),
            )
        ).error,
        /admin/,
    );
    const admin = await run(
        { action: "roles", include_members: true },
        make(ROLES.admin),
    );
    assert.equal(admin.roles[0].members[0].id, "1");
});

test("mentions in the query set the author, channel; `mentions` stays a lone id", async () => {
    const env = setup({ channels: [channel("10", "open")] });
    await run(
        {
            action: "messages",
            query: "hi <@5> <#10>",
            mentions: "<@77>",
            has: "file",
            pinned: true,
        },
        env,
    );
    const q = env.calls[0].options.query;
    assert.equal(q.get("author_id"), "5");
    assert.equal(q.get("channel_id"), "10");
    assert.equal(q.get("mentions"), "77");
    assert.equal(q.get("has"), "file");
    assert.equal(q.get("pinned"), "true");
    assert.equal(q.get("include_nsfw"), "false");
});

test("search retries while the index is not ready, then succeeds", async () => {
    let n = 0;
    const env = setup({
        rest: () => (n++ ? { messages: [] } : { retry_after: 0, code: 110000 }),
    });
    assert.equal(
        (await run({ action: "messages", query: "x" }, env)).success,
        true,
    );
    assert.equal(n, 2);
});

test("search errors are sanitized", async () => {
    const forbidden = setup({
        rest: () => {
            throw Object.assign(new Error("secret detail"), { status: 403 });
        },
    });
    assert.match(
        (await run({ action: "messages", query: "x" }, forbidden)).error,
        /permission to search/,
    );
    const broken = setup({
        rest: () => {
            throw new Error("secret detail");
        },
    });
    assert.doesNotMatch(
        (await run({ action: "messages", query: "x" }, broken)).error,
        /secret/,
    );
    const malformed = setup({ rest: () => ({ messages: { not: "a list" } }) });
    assert.equal(
        (await run({ action: "messages", query: "x" }, malformed)).error,
        "Discord search returned an invalid response.",
    );
});

test("oldest-first thread history advertises no older page", async () => {
    const mk = (id) => ({
        id,
        content: id,
        author: { id, username: id },
        createdAt: new Date(0),
        url: "u",
        attachments: new Map(),
    });
    const calls = [];
    const t = thread("55");
    t.messageCount = 999;
    t.messages.fetch = async (opts) => {
        calls.push(opts);
        return new Map([
            ["20", mk("20")],
            ["10", mk("10")],
        ]);
    };
    const env = setup({ fetched: { 55: t } });
    const asc = await run(
        {
            action: "thread_history",
            thread_id: "55",
            sort_order: "asc",
            top_n: 2,
        },
        env,
    );
    assert.deepEqual(
        asc.messages.map((m) => m.id),
        ["10", "20"],
    );
    assert.equal(asc.has_more, null);
    assert.equal(asc.oldest_id, null);
    assert.doesNotMatch(asc.note, /before=/);
    assert.equal(asc.reported_message_count, 999);
    const desc = await run(
        { action: "thread_history", thread_id: "55", top_n: 2, before: "99" },
        env,
    );
    assert.deepEqual(
        desc.messages.map((m) => m.id),
        ["20", "10"],
    );
    assert.equal(desc.has_more, true);
    assert.match(desc.note, /before=10/);
    assert.equal(calls[1].before, "99");
});

// A real discord.js REST client, configured as bot.js configures it, over a
// scripted transport: `responses` are [status, retryAfterSeconds] pairs.
function rateLimited(responses) {
    const sent = [];
    const rest = new REST({
        offset: 0,
        retries: 0,
        rejectOnRateLimit: rejectSearchRateLimit,
        makeRequest: async (url) => {
            sent.push(url);
            const [status, retry] = responses[sent.length - 1] ?? [200];
            return new Response(
                JSON.stringify(
                    status === 429
                        ? { message: "rate limited", retry_after: retry }
                        : { messages: [] },
                ),
                {
                    status,
                    headers: {
                        "Content-Type": "application/json",
                        ...(status === 429
                            ? { "Retry-After": String(retry) }
                            : {}),
                    },
                },
            );
        },
    }).setToken("test");
    const env = setup();
    env.ctx.client.rest = rest;
    return { env, sent };
}

test("a 429 is retried after its retry_after (old test_429_retries_using_retry_after)", async () => {
    const { env, sent } = rateLimited([
        [429, 0],
        [429, 0],
    ]);
    assert.equal(
        (await run({ action: "messages", query: "x" }, env)).success,
        true,
    );
    assert.equal(sent.length, 3);
});

test("a rate limit over 30 s or a third 429 fails fast instead of blocking the turn", async () => {
    const long = rateLimited([[429, 120]]);
    const started = Date.now();
    assert.match(
        (await run({ action: "messages", query: "x" }, long.env)).error,
        /temporarily unavailable/,
    );
    assert.ok(Date.now() - started < 5000);
    assert.equal(long.sent.length, 1);
    const repeated = rateLimited([
        [429, 0],
        [429, 0],
        [429, 0],
    ]);
    assert.match(
        (await run({ action: "messages", query: "x" }, repeated.env)).error,
        /temporarily unavailable/,
    );
    assert.equal(repeated.sent.length, 3);
});

test("cancelling the turn during a rate-limit wait propagates (old ..._cancellation_propagates)", async () => {
    const { env, sent } = rateLimited([[429, 20]]);
    const controller = new AbortController();
    env.ctx.signal = controller.signal;
    const pending = run({ action: "messages", query: "x" }, env);
    while (!sent.length) await new Promise((r) => setImmediate(r));
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
});

test("channel_name matches channels, never threads", async () => {
    const env = setup({
        channels: [{ ...thread("30"), name: "dev-chat" }, channel("10", "dev")],
    });
    await run({ action: "messages", query: "x", channel_name: "dev" }, env);
    assert.equal(env.calls[0].options.query.get("channel_id"), "10");
});

test("non-admins are not shown admin-only wording", () => {
    const text = (role) =>
        `${forRole(tool.description, role)}\n${JSON.stringify(tool.parameters)}`;
    assert.doesNotMatch(text(ROLES.member), /admin/i);
    assert.match(text(ROLES.admin), /include_members=true[^\n]*\[admin\]/);
});

test("at most two message searches run at once (old SEARCH_CONCURRENCY)", async () => {
    let inFlight = 0;
    let most = 0;
    const env = setup({
        rest: async () => {
            most = Math.max(most, ++inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight--;
            return { messages: [] };
        },
    });
    const results = await Promise.all(
        Array.from({ length: 5 }, () =>
            run({ action: "messages", query: "x" }, env),
        ),
    );
    assert.ok(results.every((r) => r.success));
    assert.equal(env.calls.length, 5);
    assert.equal(most, 2);
});
