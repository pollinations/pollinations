// Suites 6-9: secrets, subscriptions/DMs, flow control and restart, through
// the real bot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FAILURE_TEXT } from "../batching.js";
import {
    ADMIN_ROLE,
    boot,
    call,
    leaks,
    logs,
    net,
    say,
    toolOutputs,
} from "./harness.js";

const responses = () =>
    net.requests.filter((r) => r.url.endsWith("/v1/responses"));
const lastSent = (channel) => channel.sent.at(-1).payload;

// ---- suite 6: secrets ------------------------------------------------------

test("no token, key, PEM or env value reaches Discord, logs, gen bodies or tool results", async () => {
    const world = await boot();
    const admin = world.member("boss", { roles: [ADMIN_ROLE] });
    net.chat = () => "LGTM";
    net.github = (r) =>
        r.path.endsWith("/files") || r.headers.accept?.includes("diff")
            ? { json: [] }
            : r.path.endsWith("/merge")
              ? { status: 405, json: { message: "Not allowed" } }
              : undefined;
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "print process.env",
            }),
        ],
        () => [
            call("github_custom", {
                graphql_query: "query { viewer { login } }",
            }),
        ],
        () => [
            call("github_custom", {
                rest_url: "https://api.github.com/rate_limit",
            }),
        ],
        () => [call("github_pr", { action: "merge", pr_number: 5 })],
        () => [call("github_pr", { action: "review", pr_number: 5 })],
        () => [call("discord_search", { action: "members", top_n: 5 })],
        () => new Response("upstream exploded", { status: 500 }),
        () => [say("all done")],
    );
    await world.send(
        world.says(world.channel("general"), admin, "do everything"),
    );
    assert.deepEqual(leaks(world), []);
    // Gen is the only place the API key goes, and only as a header.
    for (const r of net.requests.filter(
        (x) => new URL(x.url).origin === "https://gen.test",
    ))
        assert.equal(
            r.headers.authorization,
            `Bearer ${process.env.POLLINATIONS_API_KEY}`,
        );
    for (const r of net.requests.filter(
        (x) =>
            new URL(x.url).origin === "https://api.github.com" &&
            !x.path.startsWith("/app/"),
    ))
        assert.match(
            r.headers.authorization,
            /^Bearer ghs_FAKE_(WRITE|READ)_e2e$/,
        );
});

// ---- suite 7: subscriptions and DMs -----------------------------------------

const dm = async (world, person, text) => {
    const channel = world.dmChannel(person.user);
    await world.send(world.message(channel, person.user, text));
    return channel.sent.at(-1).payload.content;
};

test("subscriptions are isolated per user; forged ids in arguments are ignored", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    net.gen.push(
        () => [
            call("subscribe_issue", {
                issue_number: 5,
                user_id: bob.id,
                userId: bob.id,
            }),
        ],
        () => [say("subscribed")],
    );
    await world.send(
        world.says(world.channel("general"), ada, "subscribe me to #5"),
    );
    assert.match(await dm(world, ada, "list subscriptions"), /#5/);
    assert.doesNotMatch(await dm(world, bob, "list subscriptions"), /#5/);
    // Bob cannot remove Ada's subscription, by tool or DM.
    net.gen.push(
        () => [call("unsubscribe_issue", { issue_number: 5, user_id: ada.id })],
        () => [call("unsubscribe_all", { user_id: ada.id })],
        () => [say("ok")],
    );
    await world.send(
        world.says(world.channel("general"), bob, "unsubscribe ada"),
    );
    await dm(world, bob, "unsubscribe all");
    assert.match(await dm(world, ada, "list subscriptions"), /#5/);
});

test("subscription input: injection strings, unknown issues and huge snowflakes", async () => {
    const world = await boot();
    const ada = world.member("ada");
    net.github = (r) =>
        r.path === "/graphql" && /"number":404/.test(r.body)
            ? { json: { data: { repository: { issue: null } } } }
            : undefined;
    net.gen.push(
        () => [
            call("subscribe_issue", {
                issue_number: "5; DROP TABLE subscriptions; --",
            }),
        ],
        () => [
            call("subscribe_issue", {
                issue_number: "5) { id } viewer { login",
            }),
        ],
        () => [call("subscribe_issue", { issue_number: 404 })],
        () => [call("subscribe_issue", { issue_number: 2 ** 53 + 2 })],
        () => [say("ok")],
    );
    await world.send(world.says(world.channel("general"), ada, "subscribe"));
    const outs = toolOutputs().slice(-4);
    assert.match(outs[0], /positive integer/);
    assert.match(outs[1], /positive integer/);
    assert.match(outs[2], /does not exist/);
    assert.match(outs[3], /positive integer/);
    // A user id above 2^53 round-trips exactly and does not collide.
    const big = { user: { id: "1300000000000000123", username: "big" } };
    const neighbour = { user: { id: "1300000000000000124", username: "nb" } };
    assert.match(await dm(world, big, "subscribe #7"), /Subscribed/);
    assert.match(await dm(world, big, "list"), /#7/);
    assert.doesNotMatch(await dm(world, neighbour, "list"), /#7/);
    assert.match(
        await dm(world, big, "unsubscribe all"),
        /Unsubscribed from \*\*1\*\*/,
    );
});

test("notifier: DM first, channel fallback pings only the subscriber", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const other = world.member("other");
    const general = world.channel("general");
    let state = "OPEN";
    const issue = () => ({
        number: 5,
        title: "T",
        state,
        url: "u",
        comments: {
            totalCount: 1,
            nodes: [
                { author: { login: "x" }, body: `<@${other.id}> @everyone` },
            ],
        },
        labels: { nodes: [] },
    });
    net.github = (r) =>
        r.path === "/graphql"
            ? {
                  json: {
                      data: { repository: { issue: issue(), i5: issue() } },
                  },
              }
            : undefined;
    net.chat = () => `ping <@${other.id}> @everyone <@&${world.guild.id}>`;
    net.gen.push(
        () => [call("subscribe_issue", { issue_number: 5 })],
        () => [say("ok")],
    );
    const m = world.says(general, ada, "sub #5");
    await world.send(m);
    state = "CLOSED";
    world.client.users.send = async () => {
        throw new Error("Cannot send messages to this user");
    };
    // Start the notifier through ClientReady without letting it clone (no
    // git on PATH) or keep timers alive.
    const timers = [];
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => {
        const t = realTimeout(fn, ms, ...rest);
        timers.push(t);
        return t;
    };
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
        world.client.emit("clientReady", {
            user: { tag: "polli#0", setPresence() {} },
            guilds: { cache: new Map() },
            application: { commands: { set: async () => {} } },
        });
        for (
            let i = 0;
            i < 50 &&
            !m.thread.sent.some((s) => /ping/.test(s.payload.content ?? ""));
            i++
        )
            await new Promise((r) => realTimeout(r, 20));
    } finally {
        process.env.PATH = path;
        globalThis.setTimeout = realTimeout;
        for (const t of timers) clearTimeout(t);
    }
    const note = m.thread.sent.find((s) =>
        /ping/.test(s.payload.content ?? ""),
    );
    assert.ok(note, "fell back to the subscribed channel");
    // The notifier words its message with the same model id as everything else.
    assert.ok(
        net.requests.some(
            (r) =>
                r.url.endsWith("/v1/chat/completions") &&
                JSON.parse(r.body).model === "openai/gpt-6-luna",
        ),
    );
    assert.deepEqual(note.payload.allowedMentions, {
        parse: [],
        users: [ada.id],
    });
});

// ---- suite 8: flow -----------------------------------------------------------

test("gen 402 fails at once; the queue still drains", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const general = world.channel("general");
    const first = world.says(general, ada, "a");
    net.gen.push(
        () => {
            world.send(world.says(first.thread, bob, "b", { mention: false }));
            return new Response("insufficient pollen", { status: 402 });
        },
        () => [say("answer for bob")],
    );
    await world.send(first);
    assert.equal(responses().length, 2);
    assert.match(
        first.thread.sent[0].payload.content ?? first.thread.sent[0].content,
        new RegExp(FAILURE_TEXT.slice(0, 20)),
    );
    assert.match(lastSent(first.thread).content, /answer for bob/);
});

test("a failure notice that cannot be posted does not drop the queued requests", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const first = world.says(world.channel("general"), ada, "a");
    net.gen.push(
        () => {
            first.thread.send = async () => {
                throw new Error("Missing Access");
            };
            world.send(world.says(first.thread, bob, "b", { mention: false }));
            return new Response("insufficient pollen", { status: 402 });
        },
        () => [say("answer for bob")],
    );
    await world.send(first);
    assert.equal(responses().length, 2);
    assert.match(lastSent(first.thread).content, /answer for bob/);
});

test("a gen 4xx is retried on the old fallback model", {
    timeout: 30_000,
}, async () => {
    const world = await boot();
    const models = [];
    net.gen.push(
        (body) => {
            models.push(body.model);
            return new Response("Maximum 24 tools (48 with MCP) exceeded", {
                status: 400,
            });
        },
        (body) => {
            models.push(body.model);
            return [say("fallback answer")];
        },
    );
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    await world.send(m);
    assert.deepEqual(models, [
        "community/pollinations-ai/polli",
        "z-ai/glm-5.3",
    ]);
    assert.ok(logs.some((l) => /HTTP 400/.test(l)));
    assert.match(lastSent(m.thread).content, /fallback answer/);
});

test("gen 429 and 500 are retried, at most 3 attempts", {
    timeout: 30_000,
}, async () => {
    const world = await boot();
    net.gen.push(
        () => new Response("slow down", { status: 429 }),
        () => new Response("oops", { status: 500 }),
        () => [say("third time lucky")],
    );
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    await world.send(m);
    assert.equal(responses().length, 3);
    assert.match(lastSent(m.thread).content, /third time lucky/);
});

test("members get 10 answers an hour; admins are not limited", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const admin = world.member("boss", { roles: [ADMIN_ROLE] });
    const general = world.channel("general");
    for (let i = 0; i < 11; i++) {
        net.gen.push(() => [say(`a${i}`)]);
        await world.send(world.says(general, ada, `q${i}`));
    }
    assert.equal(responses().length, 10);
    assert.match(general.sent.at(-1).payload.content, /limit of 10 answers/);
    assert.deepEqual(general.sent.at(-1).payload.allowedMentions, {
        parse: [],
    });
    for (let i = 0; i < 11; i++) {
        net.gen.push(() => [say(`b${i}`)]);
        await world.send(world.says(general, admin, `q${i}`));
    }
    assert.equal(responses().length, 21);
});

test("a thread is archived after an issue is created, not after a comment or close", async () => {
    const world = await boot();
    const admin = world.member("boss", { roles: [ADMIN_ROLE] });
    const general = world.channel("general");
    const a = world.says(general, admin, "comment");
    net.gen.push(
        () => [
            call("github_issue", {
                action: "comment",
                issue_number: 5,
                comment: "x",
            }),
        ],
        () => [call("github_issue", { action: "close", issue_number: 5 })],
        () => [say("done")],
    );
    await world.send(a);
    assert.equal(a.thread.archived, false);
    const b = world.says(general, admin, "file it");
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "d",
            }),
        ],
        () => [say("filed")],
    );
    await world.send(b);
    assert.equal(b.thread.archived, true);
    assert.match(lastSent(b.thread).content, /Issue #77/);
});

test("no archive while another request waits in the thread", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const first = world.says(world.channel("general"), ada, "file it");
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "d",
            }),
        ],
        () => {
            world.send(
                world.says(first.thread, bob, "wait, me too", {
                    mention: false,
                }),
            );
            return [say("filed")];
        },
        () => [say("hi bob")],
    );
    await world.send(first);
    assert.equal(first.thread.archived, false);
    assert.match(lastSent(first.thread).content, /hi bob/);
});

test("an inline answer in someone else's thread never archives it", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const general = world.channel("general");
    const theirs = world.thread(general, "theirs", { ownerId: ada.id });
    const botMsg = world.message(theirs, world.botUser, "earlier answer");
    const reply = world.says(theirs, ada, "file it please", {
        mention: false,
        reference: { messageId: botMsg.id },
    });
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "d",
            }),
        ],
        () => [say("filed")],
    );
    await world.send(reply);
    assert.equal(theirs.archived, false);
    // Inline answers do not ping the author.
    assert.equal(lastSent(theirs).allowedMentions.repliedUser, false);
});

test("long answers split under 2000 chars and keep code fences balanced", async () => {
    const world = await boot();
    const code = Array.from(
        { length: 120 },
        (_, i) => `const line${i} = "${"x".repeat(30)}";`,
    ).join("\n");
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    net.gen.push(() => [
        say(`Intro **bold** text\n\n\`\`\`js\n${code}\n\`\`\`\n\nOutro`),
    ]);
    await world.send(m);
    assert.ok(m.thread.sent.length > 2);
    for (const s of m.thread.sent) {
        const content = s.payload.content ?? "";
        assert.ok(content.length <= 2000, `chunk of ${content.length}`);
        assert.equal(
            (content.match(/```/g) ?? []).length % 2,
            0,
            content.slice(0, 80),
        );
    }
});

test("more than 10 images go out at most 10 per message and none are lost", async () => {
    const world = await boot();
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    const images = Array.from(
        { length: 12 },
        (_, i) => `![i](<https://media.pollinations.ai/img${i}.png>)`,
    ).join("\n");
    net.gen.push(() => [say(`Here:\n${images}`)]);
    await world.send(m);
    const files = m.thread.sent.flatMap((s) => s.payload.files ?? []);
    for (const s of m.thread.sent)
        assert.ok((s.payload.files ?? []).length <= 10);
    assert.equal(files.length, 10);
    // The 11th and 12th stay as links rather than disappearing.
    assert.match(
        m.thread.sent.map((s) => s.payload.content ?? "").join("\n"),
        /img11\.png/,
    );
});

test("attachments survive a reply that is only an oversized code block", async () => {
    const world = await boot();
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    const code = Array.from(
        { length: 150 },
        (_, i) => `line ${i} ${"y".repeat(20)}`,
    ).join("\n");
    net.gen.push(() => [
        say(
            `![p](<https://media.pollinations.ai/pic.png>)\n\`\`\`\n${code}\n\`\`\``,
        ),
    ]);
    await world.send(m);
    const files = m.thread.sent.flatMap((s) => s.payload.files ?? []);
    assert.equal(files.length, 1);
});

test("a visuals render failure falls back to the text", async () => {
    const world = await boot();
    const m = world.says(world.channel("general"), world.member("ada"), "x");
    net.mcp = () =>
        new Response(
            JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                error: { message: "render exploded" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
        );
    net.gen.push(() => [
        say(
            "Diagram:\n```mermaid\ngraph TD; A-->B\n```\n| a | b |\n|---|---|\n| 1 | 2 |",
        ),
    ]);
    await world.send(m);
    const text = m.thread.sent.map((s) => s.payload.content ?? "").join("\n");
    assert.match(text, /graph TD; A-->B/);
    assert.ok(logs.some((l) => /render failed/.test(l)));
});

// ---- suite 9: restart --------------------------------------------------------

test("after a restart the thread's history is the context; no other state is needed", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const first = world.says(
        world.channel("general"),
        ada,
        "my favourite colour is TEAL",
    );
    net.gen.push(() => [say("noted TEAL")]);
    await world.send(first);
    // Restart: drop the old handlers and start a fresh bot on the same server.
    world.client.removeAllListeners();
    const { start } = await import("../bot.js");
    start({ client: world.client });
    net.gen.push((body) => {
        const input = JSON.stringify(body.input);
        assert.match(input, /favourite colour is TEAL/);
        assert.match(input, /noted TEAL/);
        return [say("TEAL")];
    });
    await world.send(world.says(first.thread, ada, "what was it?"));
    assert.match(lastSent(first.thread).content, /TEAL/);
});
