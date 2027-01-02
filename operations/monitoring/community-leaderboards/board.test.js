import assert from "node:assert/strict";
import { test } from "node:test";
import { imageBoard, textBoard } from "./board.js";

const AS_OF = "2026-12-29 12:05";
// The public models; p/secret, the busiest, is private.
const LISTED = new Set([
    "a/chatty",
    "b/worker",
    "c/quiet",
    "a/flux",
    "b/sdxl",
    "c/broken",
    "d/refused",
]);
const text = (model, requests, total_tokens, median_tps, success = 100) => ({
    as_of: AS_OF,
    model,
    requests,
    total_tokens,
    median_tps,
    success,
});
const image = (model, requests, images, median_seconds, success) => ({
    as_of: AS_OF,
    model,
    requests,
    images,
    median_seconds,
    success,
});

test("the text board ranks busy public models by tokens, with totals over all public ones", () => {
    const board = textBoard(
        [
            text("a/chatty", 900, 1_000, 50),
            text("b/worker", 60, 9_000, 20, 93.07),
            text("c/quiet", 49, 50_000, 300),
            text("p/secret", 5_000, 1_000_000, 400),
        ],
        LISTED,
    );
    const lines = board.markdown.split("\n");
    assert.equal(
        lines[0],
        "# 💬 COMMUNITY TEXT MODEL LEADERBOARD — Last 24 hours ending 2026-12-29 12:05 UTC",
    );
    assert.match(board.html, /COMMUNITY MODELS &middot; DAILY/);
    assert.ok(board.html.includes(lines[0].split(" — ")[1]));
    assert.match(
        lines[3],
        /2 shown · 2 qualified · 50,000 tokens from other models/,
    );
    assert.match(board.html, /50\+ requests and at least 1 token/);
    assert.equal(
        lines[2],
        "**60,000 tokens** served across 3 active models (1,009 requests).",
    );
    assert.equal(lines[5], "👑 `b/worker` — 9,000 tokens · 93.07% success");
    // The quiet model counts in the totals, never on the board.
    assert.equal(lines[6], "⚡ fastest: `a/chatty` — **50 tokens/sec** median");
    assert.match(board.html, /<h1>TEXT LEADERBOARD<\/h1>/);
    assert.equal(lines[7], "🐝 workhorse: `a/chatty` — 900 requests");
    assert.doesNotMatch(board.html, /c<\/b>\/quiet/);
    assert.doesNotMatch(board.html + board.markdown, /secret/);
    assert.match(board.html, /<style id="fonts">@font-face/);
    assert.equal(textBoard([text("c/quiet", 49, 50_000, 300)], LISTED), null);
});

test("the image board ranks by images and awards the lowest median time", () => {
    const board = imageBoard(
        [
            image("a/flux", 480, 480, 9.4, 100),
            image("b/sdxl", 18, 18, 5.8, 100),
            image("c/broken", 30, 0, 0, 0),
            // Every request was refused before reaching the model.
            image("d/refused", 0, 0, 0, 0),
            image("p/secret", 900, 900, 1, 100),
        ],
        LISTED,
    );
    const lines = board.markdown.split("\n");
    assert.equal(
        lines[0],
        "# 🖼️ COMMUNITY IMAGE MODEL LEADERBOARD — Last 24 hours ending 2026-12-29 12:05 UTC",
    );
    assert.ok(board.html.includes(lines[0].split(" — ")[1]));
    assert.match(board.html, /COMMUNITY MODELS &middot; DAILY/);
    assert.equal(
        lines[2],
        "**498 images** generated across 3 active models (528 requests).",
    );
    assert.equal(lines[5], "👑 `a/flux` — 480 images · 100% success");
    assert.equal(lines[6], "⚡ fastest: `b/sdxl` — **5.8 sec/image** median");
    assert.equal(lines.at(-1), "🛡️ flawless: 2 of 2 shown at 100% success");
    assert.doesNotMatch(board.html, /c<\/b>\/broken/);
    assert.doesNotMatch(board.html + board.markdown, /secret/);
    assert.equal(imageBoard([image("c/broken", 30, 0, 0, 0)], LISTED), null);
});

test("the image board still posts when no ranked model has a recorded speed", () => {
    // A model can generate images without a measured response_time, so
    // median_seconds is 0. It stays on the board by images, but there is no
    // champion to race — the post and the board must still render.
    const board = imageBoard(
        [image("a/flux", 480, 480, 0, 100), image("b/sdxl", 20, 18, 0, 90)],
        LISTED,
    );
    const lines = board.markdown.split("\n");
    assert.equal(lines[5], "👑 `a/flux` — 480 images · 100% success");
    assert.doesNotMatch(board.markdown, /⚡ fastest/);
    assert.doesNotMatch(board.html, /class="bonus"/);
    assert.match(board.html, />—<\/span>/);
    assert.match(board.html, /a<\/b>\/flux/);

    // Contrast: a measured speed still earns the panel.
    const raced = imageBoard([image("a/flux", 480, 480, 9.4, 100)], LISTED);
    assert.match(raced.html, /class="bonus"/);
    assert.match(
        raced.markdown,
        /⚡ fastest: `a\/flux` — \*\*9\.4 sec\/image\*\*/,
    );
});

test("the image board explains output outside the table and shows actual completion rates", () => {
    const rows = [
        image("a/flux", 45, 44, 15, (100 * 44) / 45),
        image("b/sdxl", 66, 9, 20.8, (100 * 9) / 66),
        ...[9, 9, 4, 3, 2, 1, 1, 0, 0].map((n, i) =>
            image(`quiet/${i}`, [9, 9, 6, 3, 5, 2, 1, 1, 1][i], n, 1, 0),
        ),
    ];
    const board = imageBoard(rows, new Set(rows.map((r) => r.model)));
    assert.match(
        board.markdown,
        /82 images.*11 active models \(148 requests\)/,
    );
    for (const output of [board.html.split("<body>")[1], board.markdown]) {
        assert.match(
            output,
            /2 shown · 2 qualified · 29 images from other models/,
        );
        assert.match(output, /97\.78%/);
        assert.match(output, /Last 24 hours ending/);
        assert.doesNotMatch(output, /PERFECT|flawless|WEEKLY/);
    }
    assert.match(board.html, /13\.64%/);
    assert.match(board.html, /10\+ requests and at least 1 image/);
});

test("awards and totals include qualified models outside the top ten", () => {
    const rows = Array.from({ length: 11 }, (_, i) =>
        text(`public/${i}`, 50 + i, 11_000 - i * 1000, i + 1),
    );
    const board = textBoard(rows, new Set(rows.map((r) => r.model)));
    assert.match(
        board.markdown,
        /10 shown · 11 qualified · 1,000 tokens from other models/,
    );
    assert.match(board.markdown, /fastest: `public\/10`/);
    assert.match(board.markdown, /workhorse: `public\/10` — 60 requests/);
});

test("missing text speed and nearly perfect success do not earn awards", () => {
    const board = textBoard(
        [text("a/chatty", 100_000, 900_000, null, 99.999)],
        LISTED,
    );
    assert.match(board.markdown, />99\.99% success/);
    assert.doesNotMatch(
        board.html + board.markdown,
        /flawless|PERFECT|FASTEST|fastest|NaN|Infinity/,
    );
    assert.equal(textBoard([text("a/chatty", 50, 0, 0, 0)], LISTED), null);
});

test("break opportunities in rows and speed cards preserve the full Discord model name", () => {
    const name = "publisher/long_model_name";
    const board = imageBoard([image(name, 10, 10, 2, 100)], new Set([name]));
    assert.equal(board.html.match(/long_<wbr>model_<wbr>name/g)?.length, 2);
    assert.ok(board.markdown.includes(name));
    assert.doesNotMatch(board.markdown, /<wbr>/);
});
