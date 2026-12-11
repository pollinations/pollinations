// Gaps against the old Polli, through the real bot: shared turns stay
// read-only, hosted tool results reach Discord, logs stay clean, and the
// request being answered goes last.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FORMAT_FAILED_TEXT } from "../replies.js";
import { SHARED_READ_ONLY_ERROR } from "../tools.js";
import {
    boot,
    call,
    githubWrites,
    lastOutput,
    logs,
    net,
    offeredTools,
    say,
    toolOutputs,
} from "./harness.js";

// bot.js reads its environment on import, after the harness has set it.
const { describe: describeError, rerunning, stamp } = await import("../bot.js");

const responses = () =>
    net.requests.filter((r) => r.url.endsWith("/v1/responses"));

test("a mixed batch refuses member writes and subscriptions with the old notice", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const first = world.says(world.channel("general"), ada, "comment on #5");
    let joined;
    net.gen.push(
        () => {
            joined = world.send(
                world.says(first.thread, bob, "me too", { mention: false }),
            );
            return [say("thinking")];
        },
        () => [
            call("github_issue", {
                action: "comment",
                issue_number: 5,
                comment: "x",
            }),
            call("subscribe_issue", { issue_number: 5 }),
        ],
        () => [say("no")],
    );
    await world.send(first);
    await joined;
    const outs = toolOutputs();
    assert.equal(JSON.parse(outs.at(-2)).error, SHARED_READ_ONLY_ERROR);
    assert.equal(JSON.parse(outs.at(-1)).error, SHARED_READ_ONLY_ERROR);
    assert.equal(githubWrites().length, 0);
    // The shared round is offered reads only.
    const issue = offeredTools(1).find((t) => t.name === "github_issue");
    assert.ok(!issue.parameters.properties.action.enum.includes("comment"));
    assert.ok(!offeredTools(1).some((t) => t.name === "subscribe_issue"));
});

test("Assist by someone else cannot write or subscribe as the author", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const mallory = world.member("mallory");
    const target = world.says(world.channel("general"), ada, "bug in #5", {
        mention: false,
    });
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "d",
            }),
            call("unsubscribe_all", {}),
        ],
        () => [say("no")],
    );
    await world.assist(target, mallory);
    for (const out of toolOutputs().slice(-2))
        assert.equal(JSON.parse(out).error, SHARED_READ_ONLY_ERROR);
    assert.equal(githubWrites().length, 0);
});

test("a gen error body never reaches the logs", async () => {
    const world = await boot();
    net.gen.push(
        () => new Response("UPSTREAM-BODY echo of the prompt", { status: 400 }),
    );
    await world.send(
        world.says(world.channel("general"), world.member("ada"), "x"),
    );
    assert.ok(logs.some((l) => /HttpError \(HTTP 400\)/.test(l)));
    assert.ok(!logs.some((l) => /UPSTREAM-BODY/.test(l)));
    assert.equal(
        describeError(Object.assign(new Error("token sk_x"), { code: 50013 })),
        "Error code 50013",
    );
});

test("an image a hosted render tool made is attached to the answer", async () => {
    const world = await boot();
    const image = "https://media.pollinations.ai/chart123";
    net.gen.push(() => [
        {
            type: "function_call",
            call_id: "h1",
            name: "mcp__visuals__renderChart",
            arguments: "{}",
        },
        {
            type: "function_call_output",
            call_id: "h1",
            output: [
                {
                    type: "input_text",
                    text: JSON.stringify({
                        content: [
                            {
                                type: "resource_link",
                                uri: image,
                                name: "c",
                                mimeType: "image/png",
                            },
                            {
                                type: "resource_link",
                                uri: "https://evil.test/x.png",
                                name: "e",
                                mimeType: "image/png",
                            },
                        ],
                    }),
                },
            ],
        },
        say("Requests doubled."),
    ]);
    const m = world.says(
        world.channel("general"),
        world.member("ada"),
        "chart",
    );
    await world.send(m);
    // Hosted calls are the agent's own: the bot neither runs nor re-asks.
    assert.equal(responses().length, 1);
    const files = m.thread.sent.flatMap((s) => s.payload.files ?? []);
    assert.deepEqual(
        files.map((f) => f.attachment),
        [image],
    );
});

test("chatter that joins a busy thread never counts against the member limit", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const first = world.says(world.channel("general"), ada, "q");
    const joins = [];
    net.gen.push(() => {
        for (let i = 0; i < 12; i++)
            joins.push(
                world.send(
                    world.says(first.thread, bob, `chat ${i}`, {
                        mention: false,
                    }),
                ),
            );
        return [say("answer")];
    });
    await world.send(first);
    await Promise.all(joins);
    assert.ok(
        !first.thread.sent.some((s) => /limit/.test(s.payload.content ?? "")),
    );
});

test("the request being answered comes last, after the history markers and evidence", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const first = world.says(world.channel("general"), ada, "get #5");
    net.gen.push(
        () => [call("github_issue", { action: "get", issue_number: 5 })],
        () => [say("Issue 5 is open.")],
    );
    await world.send(first);
    first.thread.history.push(first.thread.sent.at(-1));
    net.gen.push((body) => {
        const input = body.input;
        assert.match(input.at(-1).content, /and again\?/);
        const close = input.findIndex((i) =>
            /END OF THREAD HISTORY/.test(i.content ?? ""),
        );
        const evidence = input.findIndex(
            (i) => i.type === "function_call_output",
        );
        assert.ok(
            close > 0 && evidence > close,
            "history, then evidence, then the trigger",
        );
        // The trigger is not also in the history.
        assert.equal(
            input.filter((i) =>
                /and again\?/.test(JSON.stringify(i.content ?? "")),
            ).length,
            1,
        );
        return [say("again")];
    });
    await world.send(world.says(first.thread, ada, "and again?"));
});

test("without GitHub credentials the tools say why, and a DM subscribe gets a hint", async () => {
    const saved = {};
    for (const name of [
        "GITHUB_APP_ID",
        "GITHUB_INSTALLATION_ID",
        "GITHUB_PRIVATE_KEY",
    ]) {
        saved[name] = process.env[name];
        delete process.env[name];
    }
    try {
        const world = await boot();
        const ada = world.member("ada");
        net.gen.push(
            () => [call("github_issue", { action: "get", issue_number: 5 })],
            () => [say("no")],
        );
        await world.send(world.says(world.channel("general"), ada, "get #5"));
        assert.ok(offeredTools(0).some((t) => t.name === "subscribe_issue"));
        assert.deepEqual(JSON.parse(lastOutput()), {
            error: "GitHub token not configured",
        });
        const dm = world.dmChannel(ada.user);
        const m = world.message(dm, ada, "subscribe #5");
        m.guild = null;
        await world.send(m);
        assert.match(
            dm.sent.at(-1).payload.content,
            /GitHub token not configured/,
        );
    } finally {
        Object.assign(process.env, saved);
    }
});

test("the thread title and trigger drop Polli's user and role mentions", async () => {
    const world = await boot();
    const role = { id: "777", tags: { botId: world.botUser.id } };
    const m = world.says(
        world.channel("general"),
        world.member("ada"),
        `<@&777> how do keys work?`,
    );
    m.mentions.roles.set(role.id, role);
    net.gen.push((body) => {
        assert.doesNotMatch(JSON.stringify(body.input), /<@&777>/);
        return [say("like this")];
    });
    await world.send(m);
    assert.equal(m.thread.name, "how do keys work?");
});

test("a reply to Polli's answer in its thread is not quoted back as user text", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const first = world.says(world.channel("general"), ada, "q");
    net.gen.push(() => [say("UNIQUE-ANSWER-TEXT")]);
    await world.send(first);
    const answer = first.thread.sent.at(-1);
    first.thread.history.push(answer);
    net.gen.push((body) => {
        assert.doesNotMatch(input(body).at(-1), /UNIQUE-ANSWER-TEXT/);
        return [say("ok")];
    });
    const input = (body) =>
        body.input.map((i) => JSON.stringify(i.content ?? ""));
    await world.send(
        world.says(first.thread, ada, "why?", {
            mention: false,
            reference: { messageId: answer.id },
        }),
    );
});

test("Assist on a DM answers instead of failing silently", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const dm = world.dmChannel(ada.user);
    const target = world.message(dm, ada, "hi");
    target.guild = null;
    const replies = [];
    await world.deliver("interactionCreate", {
        isMessageContextMenuCommand: () => true,
        commandName: "Assist",
        user: ada.user,
        member: ada,
        targetMessage: target,
        reply: async (payload) => replies.push(payload),
        deferReply: async () => {},
        deleteReply: async () => {},
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].ephemeral, true);
});

test("a repeated read in one turn is answered from the cache", async () => {
    const world = await boot();
    const get = () => call("github_issue", { action: "get", issue_number: 5 });
    net.gen.push(
        () => [get()],
        () => [get()],
        () => [say("same")],
    );
    await world.send(
        world.says(world.channel("general"), world.member("ada"), "#5?"),
    );
    const reads = net.requests.filter(
        (r) => r.path === "/graphql" && !/mutation/.test(r.body ?? ""),
    );
    assert.equal(reads.length, 1);
});

test("an issue created under a reply plan is still linked, in its own message", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const first = world.says(world.channel("general"), ada, "file it");
    net.gen.push(
        () => [
            call("github_issue", {
                action: "create",
                title: "t",
                description: "d",
            }),
        ],
        () => [
            say(
                `<polli_reply>{"replies":[{"message_ids":["${first.id}"],"text":"Filed."}],"defer":[]}</polli_reply>`,
            ),
        ],
    );
    await world.send(first);
    assert.ok(
        first.thread.sent.some((s) =>
            /\[Issue #77\]\(<https:\/\/github\.com\/pollinations\/pollinations\/issues\/77>\)/.test(
                s.payload.content ?? "",
            ),
        ),
    );
});

test("the format-failure notice replies to a request in the same thread", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const first = world.says(world.channel("general"), ada, "q");
    net.gen.push(() => [say("hi")]);
    await world.send(first);
    const second = world.says(first.thread, ada, "again");
    net.gen.push(() => [say("<polli_reply>not json</polli_reply>")]);
    await world.send(second);
    const notice = first.thread.sent.find(
        (s) => s.payload.content === `<@${ada.id}> ${FORMAT_FAILED_TEXT}`,
    );
    assert.equal(notice.payload.reply.messageReference, second.id);
});

test("stop closes the store and leaves Discord; client errors are logged, not thrown", async () => {
    const world = await boot();
    world.client.emit("error", new Error("gateway said sk_secret"));
    assert.ok(logs.some((l) => /polli client error: Error/.test(l)));
    assert.ok(!logs.some((l) => /sk_secret/.test(l)));
    let destroyed = false;
    world.client.destroy = async () => {
        destroyed = true;
    };
    await world.client.stop();
    assert.ok(destroyed);
    // The store is closed: a DM command now fails instead of answering.
    const ada = world.member("ada");
    const dm = world.dmChannel(ada.user);
    const m = world.message(dm, ada, "unsubscribe all");
    m.guild = null;
    await world.send(m);
    assert.equal(dm.sent.length, 0);
});

test("log lines carry a timestamp and level", () => {
    const lines = [];
    stamp((...args) => lines.push(args), "ERROR")("polli x failed:", "Error");
    assert.match(lines[0][0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    assert.equal(lines[0][1], "ERROR");
    assert.equal(lines[0][2], "polli x failed:");
});

// A hosted MCP call and its result, as gen returns them in one output.
const hosted = (id, name, args, result) => [
    {
        type: "function_call",
        call_id: id,
        name,
        arguments: JSON.stringify(args),
    },
    {
        type: "function_call_output",
        call_id: id,
        output: [{ type: "input_text", text: JSON.stringify(result) }],
    },
];
const textResult = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
});

test("working text around hosted calls stays private; a reaction plan in it is delivered", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const m = world.says(world.channel("general"), ada, "is #5 open?");
    net.gen.push(() => [
        say(
            `<polli_reply>{"replies":[{"message_ids":["${m.id}"],"react":["👀"]}],"defer":[]}</polli_reply>`,
        ),
        ...hosted(
            "h1",
            "mcp__github__get_issue",
            { issue_number: 5 },
            textResult({ issue: { number: 5, title: "An issue" } }),
        ),
        say("Let me check the PR too."),
        ...hosted(
            "h2",
            "mcp__github__get_pr",
            { pr_number: 6 },
            textResult({ number: 6, title: "A fix" }),
        ),
        say("Issue 5 is open."),
    ]);
    await world.send(m);
    assert.deepEqual(m.reacted, ["👀"]);
    const answer = m.thread.sent.map((s) => s.payload.content ?? "").join("\n");
    assert.match(answer, /Issue 5 is open\./);
    assert.doesNotMatch(answer, /Let me check|polli_reply/);
    // Hosted GitHub reads engage the asker like the bot's own reads.
    const dm = world.client.dms.find((d) => d.id === ada.id);
    assert.ok(dm, "auto-subscribe DM");
    assert.match(JSON.stringify(dm.payload), /sub:off:5/);
    assert.match(JSON.stringify(dm.payload), /sub:off:6/);
});

test("a reaction-only answer still delivers the images the render tools made", async () => {
    const world = await boot();
    const image = "https://media.pollinations.ai/chart9";
    const m = world.says(
        world.channel("general"),
        world.member("ada"),
        "chart",
    );
    net.gen.push(() => [
        ...hosted(
            "h1",
            "mcp__visuals__renderChart",
            {},
            {
                content: [
                    {
                        type: "resource_link",
                        uri: image,
                        name: "c",
                        mimeType: "image/png",
                    },
                ],
            },
        ),
        say(
            `<polli_reply>{"replies":[{"message_ids":["${m.id}"],"react":["📊"]}],"defer":[]}</polli_reply>`,
        ),
    ]);
    await world.send(m);
    assert.deepEqual(m.reacted, ["📊"]);
    assert.deepEqual(
        m.thread.sent
            .flatMap((s) => s.payload.files ?? [])
            .map((f) => f.attachment),
        [image],
    );
});

test("after a full answer in a thread Polli did not open, replies there get full answers", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const general = world.channel("general");
    const t = world.thread(general, "a member thread", { ownerId: ada.id });
    const inline = (body) =>
        body.input.some((i) => /responding inline/.test(i.content ?? ""));
    const seen = [];
    net.gen.push(
        (body) => {
            seen.push(inline(body));
            return [say("full answer")];
        },
        (body) => {
            seen.push(inline(body));
            return [say("still full")];
        },
    );
    await world.send(world.says(t, ada, "help"));
    const answer = t.sent.at(-1);
    t.history.push(answer);
    await world.send(
        world.says(t, ada, "and?", {
            mention: false,
            reference: { messageId: answer.id },
        }),
    );
    assert.deepEqual(seen, [false, false]);
});

test("a reply-only mention names the thread after the replied-to question", async () => {
    const world = await boot();
    const general = world.channel("general");
    const question = world.message(
        general,
        world.member("bob"),
        "Why is flux slow today?",
    );
    const m = world.says(general, world.member("ada"), "", {
        reference: { messageId: question.id },
    });
    net.gen.push(() => [say("busy GPUs")]);
    await world.send(m);
    assert.equal(m.thread.name, "Why is flux slow today?");
});

test("a forum post's opening message is sent once", async () => {
    const world = await boot();
    const forum = world.channel("forum", { type: 15 });
    const ada = world.member("ada");
    const t = world.thread(forum, "post", { ownerId: ada.id });
    const opening = world.message(t, ada, "UNIQUE-OPENING-POST");
    t.fetchStarterMessage = async () => opening;
    let count;
    net.gen.push((body) => {
        count =
            JSON.stringify(body.input).split("UNIQUE-OPENING-POST").length - 1;
        return [say("ok")];
    });
    await world.send(world.says(t, ada, "thoughts?"));
    assert.equal(count, 1);
});

test("a busy thread still gets 50 messages of history before the trigger", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const t = world.thread(world.channel("general"), "busy");
    for (let i = 0; i < 55; i++) world.message(t, ada, `old ${i}`);
    const m = world.says(t, ada, "q");
    for (let i = 0; i < 20; i++) world.message(t, bob, `later ${i}`);
    let history;
    net.gen.push((body) => {
        history = body.input.filter((i) =>
            /old \d+/.test(JSON.stringify(i.content ?? "")),
        ).length;
        return [say("ok")];
    });
    await world.send(m);
    assert.equal(history, 50);
});

test("a trigger during a run starts exactly one more run after it", async () => {
    let runs = 0;
    let release;
    const trigger = rerunning(async () => {
        runs++;
        if (runs === 1) await new Promise((resolve) => (release = resolve));
    });
    const first = trigger();
    trigger();
    trigger();
    release();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runs, 2);
});
