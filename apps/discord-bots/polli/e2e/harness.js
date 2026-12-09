// Offline end-to-end harness: a fake Discord client shaped like discord.js,
// a scripted gen server and a fake GitHub (REST + GraphQL), all behind a
// stubbed globalThis.fetch that refuses every other host. Test values only.
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";

export const SECRETS = {
    DISCORD_TOKEN: "discord-token-FAKE-e2e",
    POLLINATIONS_API_KEY: "sk_FAKE_e2e_gen_key",
    WRITE_TOKEN: "ghs_FAKE_WRITE_e2e",
    READ_TOKEN: "ghs_FAKE_READ_e2e",
};
export const ADMIN_ROLE = "911279121307414558";
export const COLLAB_ROLE = "1492562906665980105";
export const REPO = "pollinations/pollinations";
const GEN = "https://gen.test";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" });
SECRETS.PEM_LINE = PEM.split("\n")[1];

Object.assign(process.env, {
    DISCORD_TOKEN: SECRETS.DISCORD_TOKEN,
    POLLINATIONS_API_KEY: SECRETS.POLLINATIONS_API_KEY,
    POLLINATIONS_BASE_URL: GEN,
    GITHUB_APP_ID: "1",
    GITHUB_INSTALLATION_ID: "1",
    GITHUB_PRIVATE_KEY: PEM,
    POLLI_DATA_DIR: mkdtempSync(join(tmpdir(), "polli-e2e-")),
});
delete process.env.POLLI_PAT;
delete process.env.GITHUB_PROJECT_PAT;

// ---- network ---------------------------------------------------------------

export const net = {
    requests: [],
    gen: [], // scripted /v1/responses handlers: (body, n) => output[]
    chat: () => "chat answer",
    mcp: null, // (body) => Response; default: render fails
    github: null, // (req) => {status, json} | undefined for default
    genCalls: 0,
    errors: [],
};
afterEach(() => {
    const [error] = net.errors.splice(0);
    if (error) throw error;
});

const json = (status, value, headers = {}) =>
    new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json", ...headers },
    });

globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([k, v]) => [
            k.toLowerCase(),
            v,
        ]),
    );
    const parsed = new URL(url);
    const req = {
        url,
        path: parsed.pathname,
        method: init.method ?? "GET",
        headers,
        body: init.body ?? null,
    };
    net.requests.push(req);
    if (url.startsWith(`${GEN}/v1/responses`)) {
        const handler = net.gen.shift();
        if (!handler) return json(200, { output: [say("(script exhausted)")] });
        let out;
        try {
            out = await handler(JSON.parse(init.body), net.genCalls++);
        } catch (error) {
            // An assertion inside a script must fail the test, not be retried.
            net.errors.push(error);
            return json(400, { error: "script assertion failed" });
        }
        return out instanceof Response ? out : json(200, { output: out });
    }
    if (url.startsWith(`${GEN}/v1/chat/completions`))
        return json(200, {
            choices: [
                { message: { content: net.chat(JSON.parse(init.body)) } },
            ],
        });
    if (url.startsWith(`${GEN}/mcp/`))
        return net.mcp
            ? net.mcp(JSON.parse(init.body))
            : new Response("render down", { status: 500 });
    if (parsed.origin === "https://api.github.com") {
        if (req.path === "/app/installations/1/access_tokens") {
            const body = init.body ? JSON.parse(init.body) : {};
            return json(201, {
                token: body.permissions
                    ? SECRETS.READ_TOKEN
                    : SECRETS.WRITE_TOKEN,
            });
        }
        const scripted = await net.github?.(req);
        if (scripted) return json(scripted.status ?? 200, scripted.json ?? {});
        if (req.path === "/graphql")
            return json(200, { data: defaultGraphql(req) });
        if (req.method === "POST" && req.path.endsWith("/issues"))
            return json(201, {
                html_url: `https://github.com/${REPO}/issues/77`,
                number: 77,
            });
        return json(req.method === "POST" ? 201 : 200, { id: 1, body: "" });
    }
    throw new Error(`e2e: blocked real network call to ${parsed.origin}`);
};

function defaultGraphql() {
    return {
        repository: {
            issue: {
                id: "I_1",
                number: 5,
                title: "An issue",
                body: "body",
                state: "OPEN",
                url: `https://github.com/${REPO}/issues/5`,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                author: { login: "someone" },
                labels: { nodes: [] },
                assignees: { nodes: [] },
                comments: { totalCount: 0, nodes: [] },
                subIssues: { totalCount: 0, nodes: [] },
                subIssuesSummary: null,
                parent: null,
            },
        },
    };
}

export const say = (text) => ({
    type: "message",
    content: [{ type: "output_text", text }],
});
let callSeq = 0;
export const call = (name, args) => ({
    type: "function_call",
    call_id: `call_${++callSeq}`,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
});

/** Tool outputs the bot fed back to gen, newest request last. */
export const toolOutputs = () =>
    net.requests
        .filter((r) => r.url.startsWith(`${GEN}/v1/responses`))
        .flatMap((r) => JSON.parse(r.body).input)
        .filter((item) => item.type === "function_call_output")
        .map((item) => item.output);
export const lastOutput = () => toolOutputs().at(-1);
export const offeredTools = (n) =>
    JSON.parse(
        net.requests.filter((r) => r.url.startsWith(`${GEN}/v1/responses`))[n]
            .body,
    ).tools ?? [];
/** GitHub calls that change something: non-GET REST, or a GraphQL mutation. */
export const githubWrites = () =>
    net.requests.filter(
        (r) =>
            new URL(r.url).origin === "https://api.github.com" &&
            !r.path.startsWith("/app/") &&
            (r.path === "/graphql"
                ? /\bmutation\b/.test(r.body ?? "")
                : r.method !== "GET"),
    );

// ---- logs ------------------------------------------------------------------

export const logs = [];
for (const level of ["log", "error", "warn", "info"]) {
    console[level] = (...args) =>
        logs.push(
            args
                .map((a) =>
                    a instanceof Error
                        ? `${a.message}\n${a.stack}`
                        : typeof a === "string"
                          ? a
                          : JSON.stringify(a),
                )
                .join(" "),
        );
}

// ---- Discord ---------------------------------------------------------------

let seq = 1_300_000_000_000_000_000n;
export const snowflake = () => String(seq++);

const perms = (granted) => ({
    has: (wanted) => [wanted].flat().every((p) => granted.has(p)),
});
const ALL = [
    "ViewChannel",
    "ReadMessageHistory",
    "SendMessages",
    "ManageThreads",
];

export function createWorld() {
    const client = new EventEmitter();
    const botUser = {
        id: snowflake(),
        username: "polli",
        bot: true,
        tag: "polli#0",
    };
    client.user = botUser;
    client.application = { commands: { set: async () => {} } };
    client.dms = [];
    client.users = {
        send: async (id, payload) => client.dms.push({ id, payload }),
    };
    const channels = new Map();
    client.channels = {
        fetch: async (id) => {
            const channel = channels.get(String(id));
            if (!channel)
                throw Object.assign(new Error("Unknown Channel"), {
                    code: 10003,
                    status: 404,
                });
            return channel;
        },
    };
    client.rest = {
        get: async () => ({ messages: world.searchResults ?? [] }),
    };

    const everyone = {
        id: "",
        name: "@everyone",
        tags: null,
        members: new Map(),
    };
    const guild = {
        id: snowflake(),
        roles: { everyone, cache: new Map() },
        channels: { cache: new Map() },
        memberCount: 0,
        members: { cache: new Map() },
    };
    everyone.id = guild.id;
    guild.roles.cache.set(everyone.id, everyone);
    guild.members.fetch = async (id) => {
        if (id === undefined) return guild.members.cache;
        const m = guild.members.cache.get(String(id?.user ?? id));
        if (!m)
            throw Object.assign(new Error("Unknown Member"), {
                status: 404,
                code: 10007,
            });
        return m;
    };
    guild.members.search = async ({ query }) =>
        new Map(
            [...guild.members.cache].filter(([, m]) =>
                m.user.username.includes(query),
            ),
        );

    // Who may read a channel: "everyone", or a set of user ids. The bot reads
    // unless `botBlind`.
    const subjectId = (subject) =>
        typeof subject === "string"
            ? subject
            : (subject?.user?.id ?? subject?.id);
    const canRead = (channel, subject) => {
        const id = subjectId(subject);
        if (id === botUser.id) return !channel.botBlind;
        if (channel.readers === "everyone") return true;
        if (id === everyone.id) return false;
        return channel.readers.has(id);
    };

    function member(name, { roles = [], bot = false } = {}) {
        const user = {
            id: snowflake(),
            username: name,
            displayName: name,
            bot,
            tag: `${name}#0`,
        };
        const m = {
            id: user.id,
            user,
            displayName: name,
            nickname: null,
            joinedAt: new Date(0),
            roles: {
                cache: new Map(roles.map((r) => [r, { id: r, name: r }])),
            },
        };
        guild.members.cache.set(user.id, m);
        guild.memberCount = guild.members.cache.size;
        return m;
    }

    function channel(
        name,
        {
            readers = "everyone",
            type = 0,
            botBlind = false,
            parent,
            inGuild = guild,
        } = {},
    ) {
        const c = {
            id: snowflake(),
            name,
            type,
            guild: inGuild,
            guildId: inGuild.id,
            readers,
            botBlind,
            parent: parent ?? null,
            parentId: parent?.id ?? null,
            history: [],
            sent: [],
            archived: false,
            locked: false,
            members: { cache: new Map(), fetch: async () => {} },
            isThread: () => type === 11 || type === 12,
            permissionsFor: (subject) =>
                perms(new Set(canRead(c, subject) ? ALL : [])),
            sendTyping: async () => {},
            setArchived: async (value) => {
                c.archived = value;
            },
            send: async (payload) => post(c, payload),
            threads: { fetchArchived: async () => ({ threads: new Map() }) },
            messages: {
                fetch: async (opts) => {
                    if (typeof opts === "string") {
                        const m = c.history.find((x) => x.id === opts);
                        if (!m)
                            throw Object.assign(new Error("Unknown Message"), {
                                status: 404,
                                code: 10008,
                            });
                        return m;
                    }
                    let list = [...c.history];
                    if (opts?.before)
                        list = list.filter(
                            (m) => BigInt(m.id) < BigInt(opts.before),
                        );
                    if (opts?.after)
                        list = list.filter(
                            (m) => BigInt(m.id) > BigInt(opts.after),
                        );
                    list = list.slice(-(opts?.limit ?? 50)).reverse();
                    return new Map(list.map((m) => [m.id, m]));
                },
            },
        };
        c.url = `https://discord.com/channels/${inGuild.id}/${c.id}`;
        channels.set(c.id, c);
        if (inGuild === guild) guild.channels.cache.set(c.id, c);
        return c;
    }

    function thread(
        parent,
        name,
        { ownerId = botUser.id, privateTo, starter } = {},
    ) {
        const t = channel(name, {
            type: privateTo ? 12 : 11,
            parent,
            readers: privateTo
                ? new Set(privateTo.map((m) => m.id))
                : parent.readers,
            inGuild: parent.guild,
        });
        t.ownerId = ownerId;
        if (privateTo) for (const m of privateTo) t.members.cache.set(m.id, m);
        t.fetchStarterMessage = async () => starter ?? null;
        return t;
    }

    function post(c, payload, replyTo) {
        const body =
            typeof payload === "string" ? { content: payload } : payload;
        const m = message(c, { user: botUser }, body.content ?? "", {
            system: false,
        });
        Object.assign(m, { payload: body, replyTo: replyTo?.id ?? null });
        c.sent.push(m);
        return m;
    }

    function message(c, author, content, extra = {}) {
        const user = author.user ?? author;
        const m = {
            id: snowflake(),
            content,
            cleanContent: content,
            author: user,
            member: author.user ? author : null,
            channel: c,
            channelId: c.id,
            guild: c.guild ?? null,
            guildId: c.guild?.id ?? null,
            system: false,
            webhookId: null,
            createdAt: new Date(),
            attachments: new Map(),
            embeds: [],
            reactions: { cache: new Map() },
            reacted: [],
            reference: null,
            mentions: { everyone: false, users: new Map(), roles: new Map() },
            ...extra,
        };
        m.mentions.roles.some ??= (fn) =>
            [...m.mentions.roles.values()].some(fn);
        m.url = `https://discord.com/channels/${m.guildId ?? "@me"}/${c.id}/${m.id}`;
        m.react = async (emoji) => {
            m.reacted.push(emoji);
        };
        m.reply = async (payload) => post(c, payload, m);
        m.fetchReference = async () =>
            c.history.find((x) => x.id === m.reference?.messageId) ?? null;
        m.startThread = async ({ name }) => {
            const t = thread(c, name, { starter: m });
            m.thread = t;
            return t;
        };
        c.history.push(m);
        return m;
    }

    /** A guild message from `author` (a member). `mention` pings Polli. */
    function says(c, author, content, { mention = true, ...extra } = {}) {
        const m = message(
            c,
            author,
            mention ? `<@${botUser.id}> ${content}` : content,
            extra,
        );
        if (mention) m.mentions.users.set(botUser.id, botUser);
        return m;
    }

    const handlers = (event) => client.listeners(event);
    /** Delivers a gateway event and waits for the handler (and its queue). */
    const deliver = (event, payload) =>
        Promise.all(handlers(event).map((h) => h(payload)));

    function dmChannel(user) {
        const c = channel(`dm-${user.username}`, {
            readers: new Set([user.id]),
            inGuild: { id: null },
        });
        c.guild = null;
        c.guildId = null;
        return c;
    }

    const world = {
        client,
        botUser,
        guild,
        everyone,
        member,
        channel,
        thread,
        message,
        says,
        dmChannel,
        deliver,
        send: (m) => deliver("messageCreate", m),
        assist: (target, by) =>
            deliver("interactionCreate", {
                isMessageContextMenuCommand: () => true,
                commandName: "Assist",
                user: by.user,
                member: by,
                targetMessage: target,
                deferReply: async () => {},
                deleteReply: async () => {},
            }),
        /**
         * `user` clicks `customId` on a message the bot sent (`payload`), in
         * the DM of `recipientId` unless `guildId`. Resolves to what the bot
         * answered: { update } (message edit) or { reply }.
         */
        press: async (
            user,
            payload,
            customId,
            { recipientId = user.id, guildId = null } = {},
        ) => {
            const answer = {};
            await deliver("interactionCreate", {
                isButton: () => true,
                isMessageContextMenuCommand: () => false,
                customId,
                user,
                guildId,
                channel: guildId ? { guildId } : { recipientId },
                message: { components: payload.components ?? [] },
                update: async (p) => {
                    answer.update = p;
                },
                reply: async (p) => {
                    answer.reply = p;
                },
            });
            return answer;
        },
        /** Every payload the bot posted anywhere, plus DMs. */
        allOutput: () => [
            ...[...channels.values()].flatMap((c) =>
                c.sent.map((m) => m.payload),
            ),
            ...client.dms.map((d) => d.payload),
        ],
    };
    botUser.member = member("polli-bot");
    guild.members.me = { ...botUser.member, id: botUser.id, user: botUser };
    return world;
}

/** Fresh bot on a fresh fake world; resets the network script. */
export async function boot() {
    const { start } = await import("../bot.js");
    net.requests.length = 0;
    net.gen.length = 0;
    net.github = null;
    net.mcp = null;
    net.genCalls = 0;
    logs.length = 0;
    const world = createWorld();
    start({ client: world.client });
    return world;
}

/** Asserts no secret value appears in any captured surface. */
export function leaks(world) {
    const surfaces = {
        discord: JSON.stringify(world.allOutput()),
        toolResults: toolOutputs().join("\n"),
        logs: logs.join("\n"),
        genBodies: net.requests
            .filter((r) => new URL(r.url).origin === new URL(GEN).origin)
            .map((r) => r.body ?? "")
            .join("\n"),
    };
    const values = [
        SECRETS.DISCORD_TOKEN,
        SECRETS.POLLINATIONS_API_KEY,
        SECRETS.WRITE_TOKEN,
        SECRETS.READ_TOKEN,
        SECRETS.PEM_LINE,
        "BEGIN RSA PRIVATE KEY",
    ];
    return Object.entries(surfaces).flatMap(([where, text]) =>
        values
            .filter((v) => text.includes(v))
            .map((v) => `${where}: ${v.slice(0, 12)}…`),
    );
}
