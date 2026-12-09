// Automatic issue/PR subscriptions and their DM buttons, through the real bot.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AUTO_CAP, openSubscriptions } from "../subscriptions.js";
import { ADMIN_ROLE, boot, call, logs, net, say } from "./harness.js";

const V2 = 1 << 15;
// A second handle on the bot's own store, to check what it recorded.
const db = () =>
    openSubscriptions(join(process.env.POLLI_DATA_DIR, "subscriptions.db"));
const subs = (userId) => {
    const store = db();
    try {
        return store.forUser(userId);
    } finally {
        store.close();
    }
};

const flat = (components) =>
    components.flatMap((c) => [
        c,
        ...flat(c.components ?? []),
        ...(c.accessory ? [c.accessory] : []),
    ]);
const buttons = (payload) =>
    flat(payload.components ?? []).filter((c) => c.type === 2);
const texts = (payload) =>
    flat(payload.components ?? [])
        .filter((c) => c.type === 10)
        .map((c) => c.content)
        .join("\n");
const dmsTo = (world, person) =>
    world.client.dms.filter((d) => d.id === person.id).map((d) => d.payload);

/** One turn by `who` in a fresh channel in which the agent makes `calls`. */
async function turn(world, who, calls) {
    net.gen.push(
        () => calls,
        () => [say("ok")],
    );
    await world.send(world.says(world.channel("general"), who, "look"));
}
const getIssue = (n) =>
    call("github_issue", { action: "get", issue_number: n });

test("engaging with an issue subscribes the asker once, with one V2 DM", async () => {
    const world = await boot();
    const ada = world.member("ada");
    await turn(world, ada, [getIssue(5)]);
    assert.deepEqual(
        subs(ada.id).map((s) => [s.issueNumber, s.source]),
        [[5, "auto"]],
    );
    const [first] = dmsTo(world, ada);
    assert.equal(first.flags, V2);
    assert.equal(first.content, undefined);
    assert.deepEqual(first.allowedMentions, { parse: [] });
    assert.match(texts(first), /subscribed automatically/);
    assert.match(texts(first), /Discord user ID/);
    assert.deepEqual(
        buttons(first).map((b) => b.custom_id),
        ["sub:off:5", "sub:optout"],
    );

    // Repeat engagement: no second DM and the tracked state stays.
    const store = db();
    store.updateState(ada.id, 5, "closed", 3, ["bug"]);
    store.close();
    await turn(world, ada, [getIssue(5)]);
    assert.equal(dmsTo(world, ada).length, 1);
    assert.equal(subs(ada.id)[0].lastState, "closed");

    // Several new ones in one turn: one short DM, a button each.
    await turn(world, ada, [
        getIssue(12),
        call("github_issue", {
            action: "comment",
            issue_number: 13,
            comment: "x",
        }),
    ]);
    const later = dmsTo(world, ada);
    assert.equal(later.length, 2);
    assert.doesNotMatch(texts(later[1]), /Discord user ID/);
    assert.deepEqual(
        buttons(later[1]).map((b) => b.custom_id),
        ["sub:off:12", "sub:off:13", "sub:optout"],
    );
});

test("a failed tool call, a foreign repository or another tool subscribes nobody", async () => {
    const world = await boot();
    const boss = world.member("boss", { roles: [ADMIN_ROLE] });
    await turn(world, boss, [
        call("github_issue", { action: "get", issue_number: "abc" }),
        call("github_issue", { action: "get" }),
        call("github_custom", {
            rest_url: "https://api.github.com/repos/evil/other/issues/9",
        }),
    ]);
    assert.deepEqual(subs(boss.id), []);
    assert.equal(dmsTo(world, boss).length, 0);
});

test("shared turns never auto-subscribe: mixed batch and Assist by someone else", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    const first = world.says(world.channel("general"), ada, "about #5");
    let joined;
    net.gen.push(
        () => {
            joined = world.send(
                world.says(first.thread, bob, "me too", { mention: false }),
            );
            return [say("thinking")];
        },
        () => [getIssue(5)],
        () => [say("ok")],
    );
    await world.send(first);
    await joined;

    const mallory = world.member("mallory");
    const target = world.says(world.channel("general"), ada, "bug in #6", {
        mention: false,
    });
    net.gen.push(
        () => [getIssue(6)],
        () => [say("ok")],
    );
    await world.assist(target, mallory);

    for (const person of [ada, bob, mallory])
        assert.deepEqual(subs(person.id), [], person.user.username);
    assert.equal(world.client.dms.length, 0);
});

test("bot authors are never auto-subscribed", async () => {
    const world = await boot();
    const robot = world.member("robot", { bot: true });
    await turn(world, robot, [getIssue(5)]);
    assert.deepEqual(subs(robot.id), []);
});

test("opting out by DM stops auto-subscribe; opting back in restores it", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const dm = world.dmChannel(ada.user);
    const say_ = async (text) => {
        await world.send(world.message(dm, ada.user, text));
        return dm.sent.at(-1).payload.content;
    };
    assert.match(await say_("stop auto subscribe"), /are off/);
    await turn(world, ada, [getIssue(5)]);
    assert.deepEqual(subs(ada.id), []);
    assert.equal(dmsTo(world, ada).length, 0);
    assert.match(await say_("start auto subscribe"), /are on/);
    await turn(world, ada, [getIssue(5)]);
    assert.deepEqual(
        subs(ada.id).map((s) => s.issueNumber),
        [5],
    );
    assert.match(await say_("help"), /stop auto subscribe/);
    assert.match(await say_("privacy"), /Automatic subscriptions/);
    assert.match(await say_("list subscriptions"), /#5\*\* \(open\) · auto/);
});

test("buttons act only for the clicker; forged ids and other users are refused", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    await turn(world, ada, [getIssue(5)]);
    const [adaDm] = dmsTo(world, ada);

    // Bob clicking in Ada's DM, or in a server, is refused.
    const intruder = await world.press(bob.user, adaDm, "sub:off:5", {
        recipientId: ada.id,
    });
    assert.match(intruder.reply.content, /only work for the person/);
    assert.equal(intruder.reply.flags, 64);
    const inGuild = await world.press(ada.user, adaDm, "sub:optout", {
        guildId: world.guild.id,
    });
    assert.match(inGuild.reply.content, /only work for the person/);

    // Bob's own clicks, whatever the id says, act on Bob only.
    for (const id of [
        "sub:off:5",
        `sub:off:5:${ada.id}`,
        `sub:off:${ada.id}`,
        "sub:clear-auto",
        `sub:optout:${ada.id}`,
    ])
        await world.press(bob.user, adaDm, id);
    assert.deepEqual(
        subs(ada.id).map((s) => s.issueNumber),
        [5],
    );
    const stale = await world.press(bob.user, adaDm, "sub:off:5");
    assert.match(texts(stale.update), /not subscribed to #5/);
    const unknown = await world.press(bob.user, adaDm, "sub:nonsense");
    assert.match(texts(unknown.update), /expired/);

    // Ada's opt-out from Bob's button did not happen: Ada still auto-subscribes.
    await turn(world, ada, [getIssue(6)]);
    assert.deepEqual(
        subs(ada.id)
            .map((s) => s.issueNumber)
            .sort(),
        [5, 6],
    );
});

test("unsubscribe, opt out and clear-auto buttons update the DM; clear-auto keeps manual rows", async () => {
    const world = await boot();
    const ada = world.member("ada");
    await turn(world, ada, [getIssue(5), getIssue(6)]);
    const [message] = dmsTo(world, ada);
    // A manual subscription the clear must keep.
    const dm = world.dmChannel(ada.user);
    await world.send(world.message(dm, ada.user, "subscribe #7"));

    const off = await world.press(ada.user, message, "sub:off:5");
    assert.equal(off.update.flags, V2);
    assert.match(texts(off.update), /Unsubscribed from #5/);
    const disabled = buttons(off.update).filter((b) => b.disabled);
    assert.deepEqual(
        disabled.map((b) => b.custom_id),
        ["sub:off:5"],
    );
    assert.deepEqual(
        subs(ada.id)
            .map((s) => s.issueNumber)
            .sort(),
        [6, 7],
    );

    const opt = await world.press(ada.user, off.update, "sub:optout");
    assert.match(texts(opt.update), /are off[\s\S]*still follow 1 issue/);
    // One status line, replaced rather than stacked.
    assert.doesNotMatch(texts(opt.update), /Unsubscribed from #5/);
    assert.ok(
        buttons(opt.update).some(
            (b) => b.custom_id === "sub:clear-auto" && !b.disabled,
        ),
    );
    await turn(world, ada, [getIssue(8)]);
    assert.ok(!subs(ada.id).some((s) => s.issueNumber === 8));

    const clear = await world.press(ada.user, opt.update, "sub:clear-auto");
    assert.match(texts(clear.update), /Removed 1 automatic/);
    assert.deepEqual(
        subs(ada.id).map((s) => [s.issueNumber, s.source]),
        [[7, "manual"]],
    );
    assert.ok(flat(clear.update.components).length <= 40);
});

test("a manual subscribe to an automatic row keeps it and makes it manual", async () => {
    const world = await boot();
    const ada = world.member("ada");
    await turn(world, ada, [getIssue(5)]);
    const dm = world.dmChannel(ada.user);
    await world.send(world.message(dm, ada.user, "subscribe #5"));
    assert.match(dm.sent.at(-1).payload.content, /Already subscribed/);
    assert.deepEqual(
        subs(ada.id).map((s) => [s.issueNumber, s.source]),
        [[5, "manual"]],
    );
});

test("at the cap auto-subscribe silently skips", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const store = db();
    for (let n = 1000; n < 1000 + AUTO_CAP; n++)
        store.subscribe(ada.id, n, "1");
    store.close();
    await turn(world, ada, [getIssue(5)]);
    assert.equal(subs(ada.id).length, AUTO_CAP);
    assert.ok(!subs(ada.id).some((s) => s.issueNumber === 5));
    assert.equal(dmsTo(world, ada).length, 0);
});

test("closed DMs: the subscription records, the log names only the error, the intro waits", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const send = world.client.users.send;
    world.client.users.send = async () => {
        throw Object.assign(new Error(`Cannot send to ${ada.id}`), {
            code: 50007,
        });
    };
    await turn(world, ada, [getIssue(5)]);
    assert.deepEqual(
        subs(ada.id).map((s) => s.issueNumber),
        [5],
    );
    assert.ok(
        logs.some((l) => /auto-subscribe failed: Error code 50007/.test(l)),
    );
    assert.ok(!logs.some((l) => l.includes(ada.id)));
    world.client.users.send = send;
    await turn(world, ada, [getIssue(6)]);
    assert.match(texts(dmsTo(world, ada)[0]), /subscribed automatically/);
});

test("a Components V2 failure falls back to plain text", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const send = world.client.users.send;
    world.client.users.send = async (id, payload) => {
        if (payload.flags) throw new Error("Invalid Form Body");
        return send(id, payload);
    };
    await turn(world, ada, [getIssue(5)]);
    const [plain] = dmsTo(world, ada);
    assert.match(plain.content, /#5[\s\S]*stop auto subscribe/);
    assert.deepEqual(plain.allowedMentions, { parse: [] });
});

test("notifier DMs carry the buttons; the first poll of an automatic row only records it", async () => {
    const world = await boot();
    const ada = world.member("ada");
    let state = "OPEN";
    const issue = () => ({
        number: 5,
        title: "T",
        state,
        url: "u",
        comments: { totalCount: 0, nodes: [] },
        labels: { nodes: [] },
    });
    net.github = (r) =>
        r.path === "/graphql" && /issueOrPullRequest/.test(r.body)
            ? {
                  json: {
                      data: { repository: { issue: issue(), i5: issue() } },
                  },
              }
            : undefined;
    net.chat = () => "closed it";
    await turn(world, ada, [getIssue(5)]);
    const before = dmsTo(world, ada).length;

    // The notifier's next poll is captured instead of waited for, and the
    // code clone cannot run (no git on PATH).
    const realTimeout = globalThis.setTimeout;
    const next = [];
    globalThis.setTimeout = (fn, ms, ...rest) =>
        ms >= 60_000 ? next.push(fn) : realTimeout(fn, ms, ...rest);
    const path = process.env.PATH;
    process.env.PATH = "";
    const until = async (done) => {
        for (let i = 0; i < 50 && !done(); i++)
            await new Promise((r) => realTimeout(r, 20));
    };
    try {
        world.client.emit("clientReady", {
            user: { tag: "polli#0", setPresence() {} },
            guilds: { cache: new Map() },
            application: { commands: { set: async () => {} } },
        });
        // First poll: the baseline is recorded, nobody is notified.
        await until(() => next.length > 0);
        assert.equal(subs(ada.id)[0].lastState, "open");
        assert.equal(dmsTo(world, ada).length, before);
        // A real change: the DM carries both buttons.
        state = "CLOSED";
        next.shift()();
        await until(() => dmsTo(world, ada).length > before);
    } finally {
        process.env.PATH = path;
        globalThis.setTimeout = realTimeout;
    }
    const note = world.client.dms.filter((d) => d.id === ada.id).at(-1);
    assert.equal(note.id, ada.id);
    assert.equal(note.payload.flags, V2);
    assert.match(texts(note.payload), /closed it/);
    assert.deepEqual(
        buttons(note.payload).map((b) => b.custom_id),
        ["sub:off:5", "sub:optout"],
    );
});

test("an unsubscribed issue is not auto-subscribed again until an explicit subscribe", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const bob = world.member("bob");
    await turn(world, ada, [getIssue(5), getIssue(6)]);
    const [message] = dmsTo(world, ada);
    // The button dismisses #5; the DM command dismisses #6.
    await world.press(ada.user, message, "sub:off:5");
    const dm = world.dmChannel(ada.user);
    await world.send(world.message(dm, ada.user, "unsubscribe #6"));
    await turn(world, ada, [getIssue(5), getIssue(6)]);
    assert.deepEqual(subs(ada.id), []);
    assert.equal(dmsTo(world, ada).length, 1);
    // Another user is unaffected.
    await turn(world, bob, [getIssue(5)]);
    assert.deepEqual(
        subs(bob.id).map((s) => s.issueNumber),
        [5],
    );
    // An explicit subscribe clears the dismissal; auto-subscribe works again.
    await world.send(world.message(dm, ada.user, "subscribe #5"));
    await world.send(world.message(dm, ada.user, "unsubscribe all"));
    await turn(world, ada, [getIssue(5)]);
    assert.deepEqual(
        subs(ada.id).map((s) => [s.issueNumber, s.source]),
        [[5, "auto"]],
    );
});

test("dismissed issues are bounded per user, newest kept", () => {
    const store = db();
    try {
        for (let n = 1; n <= 205; n++) store.dismiss("42", n);
        store.dismiss("42", 3);
        assert.equal(store.isDismissed("42", 3), true);
        assert.equal(store.isDismissed("42", 6), false);
        assert.equal(store.isDismissed("42", 205), true);
        assert.equal(store.isDismissed("43", 205), false);
    } finally {
        store.close();
    }
});
