import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
    handleDm,
    openSubscriptions,
    pollOnce,
    startNotifier,
    subscriptionTools,
} from "./subscriptions.js";

const tmp = () => join(mkdtempSync(join(tmpdir(), "subs-")), "data", "subscriptions.db");
const node = (n, o = {}) => ({
    number: n,
    title: `Issue ${n}`,
    state: o.state ?? "OPEN",
    url: `https://github.com/pollinations/pollinations/issues/${n}`,
    comments: { totalCount: o.comments ?? 0, nodes: o.nodes ?? [] },
    labels: { nodes: (o.labels ?? []).map((name) => ({ name })) },
});

// A GitHub stand-in over a map of issues; a missing one fails like the real API.
function fakeGraphql(issues) {
    const calls = [];
    const fn = async (query, vars) => {
        calls.push({ query, vars });
        const batch = [...query.matchAll(/i(\d+): issue/g)].map((m) => Number(m[1]));
        const wanted = batch.length ? batch : [vars.number];
        for (const n of wanted)
            if (!issues[n]) throw new Error(`Could not resolve to an Issue with the number of ${n}.`);
        if (batch.length) return { repository: Object.fromEntries(batch.map((n) => [`i${n}`, issues[n]])) };
        return { repository: { issue: issues[vars.number] } };
    };
    fn.calls = calls;
    return fn;
}

const fakeDiscord = ({ dmFails = false, channelErr } = {}) => {
    const sent = [];
    return {
        sent,
        sendDm: async (id, text) => {
            if (dmFails) throw Object.assign(new Error("Cannot send"), { code: 50007 });
            sent.push(["dm", id, text]);
        },
        sendChannel: async (id, text) => {
            if (channelErr) throw channelErr;
            sent.push(["channel", id, text]);
        },
    };
};

// ---- storage ---------------------------------------------------------------

test("reopen preserves subscriptions and isolates users", () => {
    const path = tmp();
    const a = openSubscriptions(path);
    assert.ok(a.subscribe("101", 1, "1001"));
    assert.ok(a.subscribe("202", 2, "2002"));
    a.close();
    const b = openSubscriptions(path);
    assert.deepEqual(b.forUser("101").map((s) => s.issueNumber), [1]);
    assert.deepEqual(b.forUser("202").map((s) => s.issueNumber), [2]);
    assert.equal(b.unsubscribeAll("101"), 1);
    assert.equal(b.isSubscribed("101", 1), false);
    assert.equal(b.isSubscribed("202", 2), true);
    b.close();
});

test("snowflake ids beyond 2^53 round-trip exactly", () => {
    const store = openSubscriptions(tmp());
    store.subscribe("1234567890123456789", 5, "987654321098765432", "111111111111111111");
    const [sub] = store.forIssue(5);
    assert.equal(sub.userId, "1234567890123456789");
    assert.equal(sub.channelId, "987654321098765432");
    assert.equal(sub.guildId, "111111111111111111");
    store.close();
});

test("subscribe is unique per user+issue and replaces tracked state", () => {
    const store = openSubscriptions(tmp());
    store.subscribe("1", 7, "10", null, { state: "open", commentsCount: 1, labels: ["a"] });
    store.subscribe("1", 7, "10", null, { state: "closed", commentsCount: 4, labels: ["b"] });
    assert.equal(store.count(), 1);
    assert.deepEqual(store.forIssue(7)[0].lastLabels, ["b"]);
    assert.equal(store.forIssue(7)[0].lastCommentCount, 4);
    store.close();
});

test("secure_delete is on", () => {
    const store = openSubscriptions(tmp());
    assert.equal(store.pragma("secure_delete").secure_delete, 1);
    store.close();
});

test("a corrupt schema fails loudly", () => {
    const path = tmp();
    openSubscriptions(path).close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE subscriptions; CREATE VIEW subscriptions AS SELECT 1 AS id");
    db.close();
    assert.throws(() => openSubscriptions(path));
});

test("database and data dir are owner-only", { skip: process.platform === "win32" }, () => {
    const path = tmp();
    const store = openSubscriptions(path);
    store.subscribe("1", 1, "1");
    assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(`${path}-wal`).mode & 0o777, 0o600);
    store.close();
});

test("reopen repairs loose modes", { skip: process.platform === "win32" }, async () => {
    const { chmodSync, mkdirSync } = await import("node:fs");
    const path = tmp();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    chmodSync(join(path, ".."), 0o755);
    chmodSync(path, 0o644);
    openSubscriptions(path).close();
    assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
});

// ---- DM commands -----------------------------------------------------------

test("privacy commands give contact without claiming erasure", async () => {
    const store = openSubscriptions(tmp());
    for (const cmd of ["privacy", "Privacy Policy", "delete data", "delete my data"]) {
        const reply = await handleDm(cmd, "123", "9", { store, graphql: fakeGraphql({}) });
        assert.match(reply, /https:\/\/pollinations\.ai\/privacy/);
        assert.match(reply, /hello@pollinations\.ai/);
        assert.match(reply, /deletion or correction/);
        assert.match(reply, /subscriptions only/);
        assert.match(reply, /does not erase/);
    }
    store.close();
});

test("DM subscribe/unsubscribe/list/help flow", async () => {
    const store = openSubscriptions(tmp());
    const deps = { store, graphql: fakeGraphql({ 12: node(12, { comments: 3, labels: ["bug"] }) }) };
    const dm = (t) => handleDm(t, "5", "77", deps);

    assert.equal(await dm("subscribe #999"), "Issue #999 does not exist.");
    assert.match(await dm("subscribe to 12"), /Subscribed to \*\*#12\*\*: Issue 12/);
    const [sub] = store.forIssue(12);
    assert.equal(sub.channelId, "77");
    assert.equal(sub.guildId, null);
    assert.equal(sub.lastCommentCount, 3);
    assert.deepEqual(sub.lastLabels, ["bug"]);

    assert.match(await dm("My Subscriptions"), /🟢 \*\*#12\*\* \(open\)[\s\S]*1 subscription\(s\) total/);
    assert.equal(await dm("unsubscribe from 13"), "You weren't subscribed to #13");
    assert.equal(await dm("unsubscribe #12"), "✅ Unsubscribed from **#12**");
    assert.equal(store.isSubscribed("5", 12), false, "unsubscribe must not re-subscribe");
    await dm("subscribe #12");
    assert.equal(await dm("unsubscribe all"), "✅ Unsubscribed from **1** issue(s)");
    assert.equal(await dm("unsubscribe all"), "You didn't have any active subscriptions");
    assert.match(await dm("list"), /don't have any active subscriptions/);
    assert.match(await dm("hello"), /^\*\*DM Commands:\*\*[\s\S]*@mention me in a server channel!$/);
    store.close();
});

test("tools take identity from ctx and are registered", async () => {
    const store = openSubscriptions(tmp());
    const tools = subscriptionTools({ store, graphql: fakeGraphql({ 3: node(3) }) });
    assert.deepEqual(
        tools.map((t) => t.name),
        ["subscribe_issue", "unsubscribe_issue", "unsubscribe_all", "list_subscriptions"],
    );
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    const ctx = { userId: "8", channelId: "20", guildId: "30" };
    assert.equal((await by.subscribe_issue.run({ issue_number: 3 }, ctx)).success, true);
    assert.equal(store.forIssue(3)[0].guildId, "30");
    assert.equal((await by.unsubscribe_issue.run({ issue_number: 3 }, { userId: "9" })).success, false);
    assert.equal((await by.unsubscribe_all.run({}, ctx)).success, true);
    store.close();
});

// ---- notifier --------------------------------------------------------------

const setup = (issues, discord = fakeDiscord(), ask = async () => "AI says hi") => {
    const store = openSubscriptions(tmp());
    const graphql = fakeGraphql(issues);
    return { store, graphql, discord, ask };
};

test("poll diffs state, comments and labels and DMs the AI message", async () => {
    const issues = { 4: node(4, { state: "OPEN" }) };
    const deps = setup(issues);
    deps.store.subscribe("1", 4, "10", null, { state: "open", commentsCount: 0, labels: ["old"] });
    issues[4] = node(4, {
        state: "CLOSED",
        comments: 1,
        labels: ["new"],
        nodes: [{ author: { login: "bob" }, body: "fixed it" }],
    });
    let prompt = "";
    deps.ask = async (p) => ((prompt = p), "AI says hi");
    await pollOnce(deps);
    assert.deepEqual(deps.discord.sent, [["dm", "1", "AI says hi"]]);
    for (const expected of ["closed", "bob", "fixed it", "labels_added", "labels_removed"])
        assert.ok(prompt.includes(expected), expected);
    // state stored: no duplicate on the next poll
    await pollOnce(deps);
    assert.equal(deps.discord.sent.length, 1);
    deps.store.close();
});

test("no notification when nothing changed", async () => {
    const deps = setup({ 4: node(4, { comments: 2, labels: ["x"] }) });
    deps.store.subscribe("1", 4, "10", null, { state: "open", commentsCount: 2, labels: ["x"] });
    await pollOnce(deps);
    assert.equal(deps.discord.sent.length, 0);
    deps.store.close();
});

test("a failed DM falls back to a channel mention", async () => {
    const deps = setup({ 4: node(4, { state: "CLOSED" }) }, fakeDiscord({ dmFails: true }));
    deps.store.subscribe("1", 4, "10", null, { state: "open" });
    await pollOnce(deps);
    assert.deepEqual(deps.discord.sent, [["channel", "10", "<@1> AI says hi"]]);
    deps.store.close();
});

test("a deleted channel drops the subscription", async () => {
    const err = Object.assign(new Error("Unknown Channel"), { code: 10003 });
    const deps = setup({ 4: node(4, { state: "CLOSED" }) }, fakeDiscord({ dmFails: true, channelErr: err }));
    deps.store.subscribe("1", 4, "10", null, { state: "open" });
    await pollOnce(deps);
    assert.equal(deps.store.isSubscribed("1", 4), false);
    deps.store.close();
});

test("a deleted issue is probed out without losing the others", async () => {
    const deps = setup({ 4: node(4) });
    deps.store.subscribe("1", 4, "10");
    deps.store.subscribe("1", 99, "10");
    await pollOnce(deps);
    assert.equal(deps.store.isSubscribed("1", 99), false);
    assert.equal(deps.store.isSubscribed("1", 4), true);
    deps.store.close();
});

test("all subscribed issues are fetched in one batched query", async () => {
    const deps = setup({ 1: node(1), 2: node(2), 3: node(3) });
    for (const n of [1, 2, 3]) deps.store.subscribe("1", n, "10");
    await pollOnce(deps);
    assert.equal(deps.graphql.calls.length, 1);
    assert.match(deps.graphql.calls[0].query, /i1: issue[\s\S]*i2: issue[\s\S]*i3: issue/);
    deps.store.close();
});

test("an ask failure still notifies with a plain message", async () => {
    const deps = setup({ 4: node(4, { state: "CLOSED" }) });
    deps.ask = async () => {
        throw new Error("model down");
    };
    deps.store.subscribe("1", 4, "10", null, { state: "open" });
    await pollOnce(deps);
    assert.match(deps.discord.sent[0][2], /#4[\s\S]*closed/);
    deps.store.close();
});

test("startNotifier polls on start and stop halts it", async () => {
    const deps = setup({ 4: node(4, { state: "CLOSED" }) });
    deps.store.subscribe("1", 4, "10", null, { state: "open" });
    const stop = startNotifier({ ...deps, intervalMs: 10 });
    await new Promise((r) => setTimeout(r, 60));
    stop();
    const calls = deps.graphql.calls.length;
    assert.ok(calls >= 1);
    assert.equal(deps.discord.sent.length, 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(deps.graphql.calls.length, calls);
    deps.store.close();
});
