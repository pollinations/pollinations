import assert from "node:assert/strict";
import test from "node:test";
import {
    answerOrRetry,
    deliverReply,
    EMPTY_FALLBACK_TEXT,
    ReplyPlanError,
    workingReactions,
} from "./replies.js";

const plan = (replies, defer = []) =>
    `<polli_reply>${JSON.stringify({ replies, defer })}</polli_reply>`;

function setup() {
    const channel = { id: 1 };
    const sent = [];
    const reacted = [];
    const make = (id, author, reactions = []) => ({
        id,
        author: { id: author },
        channel,
        reactions,
    });
    const opts = (messages, extra = {}) => ({
        messages,
        channel,
        send: async (body, o) => sent.push({ body, ...o }),
        react: async (m, e) => reacted.push([m.id, e]),
        ...extra,
    });
    return { sent, reacted, make, opts };
}

test("working reaction does not leak planning text or finish the request", async () => {
    const { make, opts, sent, reacted } = setup();
    const m = make(10, 100);
    await workingReactions("Private tool planning", opts([m]));
    await workingReactions(
        plan([{ message_ids: ["10"], text: "leak", react: ["👀"] }]),
        opts([m]),
    );
    assert.equal(sent.length + reacted.length, 0);
    await workingReactions(
        plan([{ message_ids: ["10"], react: ["👀", "🐝"] }]),
        opts([m]),
    );
    assert.equal(reacted.length, 2);
    assert.equal(sent.length, 0);
});

test("reaction only, deduped, multiple AI-chosen emojis", async () => {
    const { make, opts, sent, reacted } = setup();
    await deliverReply(
        plan([{ message_ids: ["10"], react: ["🐝", "😂", "🐝", "❤️"] }]),
        opts([make(10, 100)]),
    );
    assert.deepEqual(
        reacted.map((r) => r[1]),
        ["🐝", "😂", "❤️"],
    );
    assert.equal(sent.length, 0);
});

test("reaction plus text", async () => {
    const { make, opts, sent, reacted } = setup();
    await deliverReply(
        plan([{ message_ids: ["10"], react: ["👍"], text: "You're welcome!" }]),
        opts([make(10, 100)]),
    );
    assert.equal(reacted.length, 1);
    assert.equal(sent[0].body, "You're welcome!");
});

test("cap counts existing reactions but allows joining one", async () => {
    const { make, opts, sent, reacted } = setup();
    const existing = Array.from({ length: 20 }, (_, i) => ({
        emoji: String.fromCodePoint(0x1f600 + i),
        me: false,
    }));
    await deliverReply(
        plan([{ message_ids: ["10"], react: ["🐝", "😀"] }]),
        opts([make(10, 100, existing)]),
    );
    assert.deepEqual(reacted, [[10, "😀"]]);
    assert.equal(sent.length, 0);
});

test("reaction failure falls back to text without retry", async () => {
    const { make, opts, sent } = setup();
    await deliverReply(
        plan([{ message_ids: ["10"], react: ["🐝"] }]),
        opts([make(10, 100)], {
            react: async () => {
                throw new Error("no access");
            },
        }),
    );
    assert.match(sent[0].body, /couldn't add/);
});

test("combined reply tags users, separate replies thread, defer returned", async () => {
    const { make, opts, sent } = setup();
    const a = make(10, 100);
    const b = make(20, 200);
    await deliverReply("Both answers", opts([a, b]));
    assert.equal(sent[0].body, "<@100> <@200>\nBoth answers");
    sent.length = 0;
    await deliverReply(
        plan([
            { message_ids: ["10"], text: "first" },
            { message_ids: ["20"], text: "second" },
        ]),
        opts([a, b]),
    );
    assert.deepEqual(
        sent.map((s) => s.replyTo.id),
        [10, 20],
    );
    const deferred = await deliverReply(
        plan([{ message_ids: ["20"], text: "done" }], ["10"]),
        opts([a, b]),
    );
    assert.deepEqual(deferred, ["10"]);
});

test("invalid targets and emojis have no side effects", async () => {
    const { make, opts, sent, reacted } = setup();
    for (const item of [
        { message_ids: ["999"], react: ["🐝"] },
        { message_ids: ["10", "10"], text: "duplicate" },
        { message_ids: ["10"], react: ["hello"] },
        { message_ids: ["10"], react: ["🐝😂"] },
        { message_ids: ["10"], react: Array(21).fill("🐝") },
        { message_ids: ["10"] },
    ])
        await assert.rejects(
            deliverReply(plan([item]), opts([make(10, 100)])),
            ReplyPlanError,
        );
    await assert.rejects(
        deliverReply("<polli_reply>oops", opts([make(10, 100)])),
        ReplyPlanError,
    );
    assert.equal(sent.length + reacted.length, 0);
});

test("empty answer retries once without tools, then a fixed apology", async () => {
    assert.equal(await answerOrRetry("hi", { retry: assert.fail }), "hi");
    assert.equal(
        await answerOrRetry("", { retry: async () => "retried" }),
        "retried",
    );
    assert.equal(
        await answerOrRetry("", { retry: async () => "" }),
        EMPTY_FALLBACK_TEXT,
    );
    assert.equal(
        await answerOrRetry("", { hasFiles: true, retry: async () => "" }),
        "",
    );
});
