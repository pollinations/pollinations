import assert from "node:assert/strict";
import { test } from "node:test";
import { imageBoard, textBoard } from "./board.js";

const DATE = "2026-10-31";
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
    model,
    requests,
    total_tokens,
    median_tps,
    success,
});
const image = (model, requests, images, median_seconds, success) => ({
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
        DATE,
        LISTED,
    );
    const lines = board.markdown.split("\n");
    // Worded like the image board's post, line for line.
    assert.equal(lines[0], `# 💬 COMMUNITY TEXT MODEL LEADERBOARD — ${DATE}`);
    assert.equal(
        lines[2],
        "**60,000 tokens** served in 24 hours across 3 models (1,009 requests).",
    );
    assert.equal(lines[4], "👑 `b/worker` — 9,000 tokens · 93.07% success");
    // The quiet model counts in the totals, never on the board.
    assert.equal(lines[5], "⚡ fastest: `a/chatty` — **50 tokens/sec** median");
    assert.match(board.html, /<h1>TEXT LEADERBOARD<\/h1>/);
    assert.equal(lines[6], "🐝 workhorse: `a/chatty` — 900 requests");
    assert.doesNotMatch(board.html, /c<\/b>\/quiet/);
    assert.doesNotMatch(board.html + board.markdown, /secret/);
    assert.match(board.html, /<style id="fonts">@font-face/);
    assert.equal(
        textBoard([text("c/quiet", 49, 50_000, 300)], DATE, LISTED),
        null,
    );
});

test("the image board ranks models with images, fastest first", () => {
    const board = imageBoard(
        [
            image("a/flux", 500, 480, 9.4, 100),
            image("b/sdxl", 20, 18, 5.8, 100),
            image("c/broken", 30, 0, 0, 0),
            // Every request was refused before reaching the model.
            image("d/refused", 0, 0, 0, 0),
            image("p/secret", 900, 900, 1, 100),
        ],
        DATE,
        LISTED,
    );
    const lines = board.markdown.split("\n");
    assert.equal(
        lines[2],
        "**498 images** generated in 24 hours across 3 models (550 requests).",
    );
    assert.equal(lines[4], "👑 `a/flux` — 480 images · 100% success");
    assert.equal(lines[5], "⚡ fastest: `b/sdxl` — **5.8 sec/image** median");
    assert.equal(lines.at(-1), "🛡️ flawless: 2 models at 100% success");
    assert.doesNotMatch(board.html, /c<\/b>\/broken/);
    assert.doesNotMatch(board.html + board.markdown, /secret/);
    assert.equal(
        imageBoard([image("c/broken", 30, 0, 0, 0)], DATE, LISTED),
        null,
    );
});

test("the image board still posts when no ranked model has a recorded speed", () => {
    // A model can generate images without a measured response_time, so
    // median_seconds is 0. It stays on the board by images, but there is no
    // champion to race — the post and the board must still render.
    const board = imageBoard(
        [image("a/flux", 500, 480, 0, 100), image("b/sdxl", 20, 18, 0, 90)],
        DATE,
        LISTED,
    );
    const lines = board.markdown.split("\n");
    assert.equal(lines[4], "👑 `a/flux` — 480 images · 100% success");
    assert.doesNotMatch(board.markdown, /⚡ fastest/);
    assert.doesNotMatch(board.html, /class="bonus"/);
    assert.match(board.html, /a<\/b>\/flux/);

    // Contrast: a measured speed still earns the panel.
    const raced = imageBoard(
        [image("a/flux", 500, 480, 9.4, 100)],
        DATE,
        LISTED,
    );
    assert.match(raced.html, /class="bonus"/);
    assert.match(
        raced.markdown,
        /⚡ fastest: `a\/flux` — \*\*9\.4 sec\/image\*\*/,
    );
});

test("escapes HTML/CSS injection in model names/dates and sanitizes Discord inline code", () => {
    const xssModel =
        'evil/<img src="http://169.254.169.254/latest" onerror="alert(1)">`\n@everyone';
    const xssFast = "fast/<svg onload=alert(1)>";
    const b = textBoard(
        [
            text(xssModel, 100, 5_000, 10, 100),
            text(xssFast, 80, 1_000, 99, 100),
        ],
        "2026-10-31<script>x</script>",
        new Set([xssModel, xssFast]),
    );
    assert.ok(b);
    assert.doesNotMatch(b.html, /<img\b|<svg\b|<script>x<\/script>/i);
    assert.match(
        b.html,
        /&lt;img src=&quot;http:\/\/169\.254\.169\.254\/latest&quot;/,
    );
    assert.match(b.html, /2026-10-31&lt;script&gt;x&lt;\/script&gt;/);

    const mdLines = b.markdown.split("\n");
    assert.ok(!mdLines[4].includes("\n@everyone"));
    assert.equal(mdLines[4].match(/`/g)?.length, 2);
});
