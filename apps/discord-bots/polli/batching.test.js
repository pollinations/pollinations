import assert from "node:assert/strict";
import test from "node:test";
import {
    createBatcher,
    describePending,
    INLINE_SYSTEM_PROMPT,
    inlineHistory,
    inlineText,
} from "./batching.js";
import { ROLES, sharedRole } from "./tools.js";

const gate = () => {
    let open;
    const promise = new Promise((r) => {
        open = r;
    });
    return { promise, open };
};
const channelOf = (id) => {
    const sent = [];
    return { id, sent, send: async (t) => sent.push(t) };
};
const req = (channel, user, text, id) => ({
    channel,
    user: { id: user },
    text,
    sourceMessage: id ? { id, author: { id: user } } : null,
});

test("overlap queues, other channels run, queue drains in order", async () => {
    const processed = [];
    const entered = gate();
    const release = gate();
    const batcher = createBatcher({
        run: async (r) => {
            processed.push([r.channel.id, r.text]);
            if (r.text === "first") {
                entered.open();
                await release.promise;
            }
        },
    });
    const one = channelOf(1);
    const first = batcher.submit(req(one, 1, "first"));
    await entered.promise;
    await batcher.submit(req(one, 1, "second"));
    assert.equal(batcher.isBusy(1), true);
    await batcher.submit(req(channelOf(2), 1, "other"));
    release.open();
    await first;
    assert.deepEqual(processed, [
        [1, "first"],
        [2, "other"],
        [1, "second"],
    ]);
    assert.equal(batcher.isBusy(1), false);
});

test("failure is reported to the batch's users and releases admission", async () => {
    const channel = channelOf(1);
    const batcher = createBatcher({
        run: async () => {
            throw new Error("boom");
        },
    });
    await batcher.submit(req(channel, 42, "x"));
    assert.match(channel.sent[0].content, /<@42>/);
    // The requesters are pinged, as the old Polli's notice did.
    assert.deepEqual(channel.sent[0].allowedMentions, {
        parse: [],
        users: ["42"],
    });
    assert.equal(batcher.isBusy(1), false);
    await batcher.submit(req(channel, 42, "y"));
    assert.equal(channel.sent.length, 2);
});

test("deferred request runs under its own user", async () => {
    const channel = channelOf(1);
    const ran = [];
    const batcher = createBatcher({
        run: async (r) => {
            ran.push(r.user.id);
            if (r.user.id === 11) return [req(channel, 22, "write", 5)];
        },
    });
    await batcher.submit(req(channel, 11, "read", 4));
    assert.deepEqual(ran, [11, 22]);
});

test("takePending joins same-user and readable others; mixed is read-only", async () => {
    const channel = channelOf(1);
    let seen;
    const entered = gate();
    const release = gate();
    const batcher = createBatcher({
        canRead: (_c, user) => user.id !== 3,
        run: async (r, turn) => {
            if (r.text !== "first") return;
            entered.open();
            await release.promise;
            const same = turn.takePending({ allowMixed: false });
            assert.deepEqual(
                same.map((x) => x.text),
                ["same"],
            );
            assert.equal(turn.mixed, false);
            const joined = turn.takePending({ allowMixed: true });
            assert.deepEqual(
                joined.map((x) => x.text),
                ["other"],
            );
            assert.equal(turn.mixed, true);
            seen = turn.authorIds();
        },
    });
    const first = batcher.submit(req(channel, 1, "first", 10));
    await entered.promise;
    await batcher.submit(req(channel, 1, "same", 11));
    await batcher.submit(req(channel, 2, "other", 12));
    await batcher.submit(req(channel, 3, "hidden", 13));
    release.open();
    await first;
    assert.deepEqual(seen, [1, 2]);
    assert.equal(sharedRole([ROLES.admin, ROLES.member]), ROLES.member);
});

test("a turn carrying evidence never absorbs other users", async () => {
    const channel = channelOf(1);
    const ran = [];
    const entered = gate();
    const release = gate();
    let joined;
    const batcher = createBatcher({
        run: async (r, turn) => {
            ran.push(r.text);
            if (r.text !== "first") return;
            entered.open();
            await release.promise;
            joined = turn.takePending({ allowMixed: true, evidence: true });
        },
    });
    const first = batcher.submit(req(channel, 1, "first", 10));
    await entered.promise;
    await batcher.submit(req(channel, 2, "other", 12));
    release.open();
    await first;
    assert.deepEqual(joined, []);
    assert.deepEqual(ran, ["first", "other"]);
});

test("refreshHistory runs for the next request, excluding queued messages", async () => {
    const channel = channelOf(1);
    const calls = [];
    const batcher = createBatcher({
        refreshHistory: async (r, excluded) =>
            calls.push([r.text, [...excluded]]),
        run: async (r) => {
            if (r.text === "a") await batcher.submit(req(channel, 1, "b", 7));
        },
    });
    await batcher.submit(req(channel, 1, "a", 6));
    assert.deepEqual(calls, [["b", [7]]]);
});

test("describePending announces id/author and carries attachments", () => {
    const [note, user] = describePending([
        {
            ...req(channelOf(1), 2, "second", 20),
            imageUrls: ["https://x/i.png"],
            fileUrls: ["https://x/f.txt"],
        },
    ]);
    assert.match(note.content, /ID 20; author <@2>/);
    assert.match(
        user.content[0].text,
        /second\nAttached video\/files:\nhttps:\/\/x\/f.txt/,
    );
    assert.equal(user.content[1].image_url.url, "https://x/i.png");
});

test("inline history: oldest first, skips trigger, bots are assistant, attachments named", () => {
    const att = (name) => ({ name });
    const fetched = [
        { id: "9", content: "trigger", author: { username: "t" } },
        {
            id: "8",
            content: "",
            attachments: [att("table_1.png"), att("a.txt")],
            author: { username: "u" },
        },
        { id: "7", content: "hi", author: { bot: true } },
        { id: "6", content: "", attachments: [], author: { username: "u" } },
    ];
    assert.deepEqual(inlineHistory(fetched, "9"), [
        { role: "user", content: "[u]: [embed]" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "[u]: [Attached: table image, a.txt]" },
    ]);
    assert.match(INLINE_SYSTEM_PROMPT, /1-5 WORDS/);
    assert.match(inlineText("  ", true), /media/);
    assert.equal(inlineText("yo", true), "yo");
});
