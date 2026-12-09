import assert from "node:assert/strict";
import test from "node:test";
import {
    deliver,
    extractBlockLatex,
    extractMermaidFences,
    extractTables,
    inlineLatexToUnicode,
    renderVisuals,
    splitCodeBlocks,
    tableAsMarkdown,
    truncateDecimals,
} from "./media.js";

const TABLE = "| a | b |\n|:--|--:|\n| 1 | 2 |\n| 3 | 4 |";

test("a markdown table becomes a placeholder with its alignments", () => {
    const { text, tables } = extractTables(`before\n${TABLE}\nafter`);
    assert.equal(text, "before\n__TABLE_IMG_0__\nafter");
    assert.deepEqual(tables[0], {
        headers: ["a", "b"],
        rows: [
            ["1", "2"],
            ["3", "4"],
        ],
        alignments: ["left", "right"],
    });
});

test("pipes in prose or inside a code fence are not tables", () => {
    assert.equal(extractTables("a | b\nplain").tables.length, 0);
    assert.equal(extractTables(`\`\`\`\n${TABLE}\n\`\`\``).tables.length, 0);
});

test("mermaid fences and block latex are found", () => {
    const [{ source }] = extractMermaidFences("x\n```mermaid\nA-->B\n```\ny");
    assert.equal(source, "A-->B");
    assert.deepEqual(extractBlockLatex("$$x^2$$ and \\[y\\] and $z$"), [
        "$$x^2$$",
        "\\[y\\]",
    ]);
});

test("inline latex becomes unicode; prices and plain text stay", () => {
    assert.equal(inlineLatexToUnicode("$\\alpha + \\beta^{2}$"), "α + β^2");
    assert.equal(inlineLatexToUnicode("costs $5 or $6"), "costs $5 or $6");
});

test("long decimals are truncated, short ones kept", () => {
    assert.equal(truncateDecimals("pi is 3.14159265358979"), "pi is 3.1416...");
    assert.equal(truncateDecimals("x = 2.50000000001"), "x = 2.5...");
    assert.equal(truncateDecimals("1.5 and 2.1234567"), "1.5 and 2.1234567");
});

test("code blocks split between lines and keep their fence", () => {
    const block = `\`\`\`js\n${Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n")}\n\`\`\``;
    const parts = splitCodeBlocks(block, 40);
    assert.ok(parts.length > 1);
    for (const part of parts) {
        assert.ok(part.length <= 40);
        assert.ok(part.startsWith("```js\n") && part.endsWith("```"));
    }
    assert.equal(
        parts.map((p) => p.slice(6, -3)).join(""),
        block.slice(6, -3).replace(/\n?$/, "\n"),
    );
});

test("renderVisuals swaps each visual for a marker line", async () => {
    const calls = [];
    const { text, images } = await renderVisuals(
        `intro\n\`\`\`mermaid\nA-->B\n\`\`\`\n${TABLE}\n$$E=mc^2$$\nπ≈3.14159265358979 $\\pi$`,
        {
            renderDiagram: async (s) => {
                calls.push(["d", s]);
                return "https://m/d.png";
            },
            renderTable: async (t) => {
                calls.push(["t", t]);
                return "https://m/t.png";
            },
            renderMath: async (m) => {
                calls.push(["m", m]);
                return "https://m/m.png";
            },
        },
    );
    assert.deepEqual(
        images.map((i) => [i.marker, i.name]),
        [
            ["__INLINE_IMG_mermaid_0__", "diagram_0.png"],
            ["__INLINE_IMG_table_1__", "table_0.png"],
            ["__INLINE_IMG_equation_2__", "equation_0.png"],
        ],
    );
    assert.equal(calls[2][1].latex, "E=mc^2");
    assert.equal(calls[1][1].headers.length, 2);
    for (const { marker } of images)
        assert.match(text, new RegExp(`\\n${marker}\\n`));
    assert.match(text, /3\.1416\.\.\. π/);
});

test("a failed render leaves readable text", async () => {
    const boom = async () => {
        throw new Error("down");
    };
    const { text, images } = await renderVisuals(
        `\`\`\`mermaid\nA-->B\n\`\`\`\n${TABLE}\n$$x$$`,
        { renderDiagram: boom, renderTable: boom, renderMath: boom },
    );
    assert.equal(images.length, 0);
    assert.match(text, /```mermaid\nA-->B\n```/);
    assert.match(text, /```\n\| a \| b \|/);
    assert.match(text, /```latex\n\$\$x\$\$\n```/);
});

test("table links are numbered and listed; inline markup is kept for the Worker", async () => {
    let seen;
    const { text } = await renderVisuals(
        "| n | l |\n|---|---|\n| **bold** | [site](https://www.example.com/x) |",
        {
            renderTable: async (t) => {
                seen = t;
                return "https://m/t.png";
            },
        },
    );
    assert.deepEqual(seen.rows, [["**bold**", "[1] (example.com)"]]);
    assert.match(text, /\*\*References:\*\*\n- https:\/\/www\.example\.com\/x/);
});

test("tables over 50 rows are paged and wider than 30 columns fall back", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| ${i} |`).join("\n");
    const pages = [];
    const { images } = await renderVisuals(`| n |\n|---|\n${rows}`, {
        renderTable: async (t) => {
            pages.push(t);
            return `https://m/${pages.length}.png`;
        },
    });
    assert.deepEqual(
        pages.map((p) => p.rows.length),
        [50, 50, 20],
    );
    assert.equal(images.length, 3);
    assert.deepEqual(
        pages.map((p) => p.title),
        ["Table · 1/3", "Table · 2/3", "Table · 3/3"],
    );
    const wide = Array.from({ length: 31 }, (_, i) => `c${i}`);
    const out = await renderVisuals(
        `| ${wide.join(" | ")} |\n|${"---|".repeat(31)}\n| ${wide.join(" | ")} |`,
        { renderTable: async () => "https://m/x.png" },
    );
    assert.equal(out.images.length, 0);
    assert.match(out.text, /```/);
});

test("tableAsMarkdown aligns columns", () => {
    assert.equal(
        tableAsMarkdown(["a", "bb"], [["ccc", "d"]]),
        "| a   | bb |\n| --- | -- |\n| ccc | d  |",
    );
});

const recorder = () => {
    const sent = [];
    return {
        sent,
        send: async (payload, first) => void sent.push({ ...payload, first }),
    };
};
const file = (n) => ({ attachment: `https://m/${n}.png`, name: `${n}.png` });

test("first message is a reply, embeds suppressed, long text split in 2000", async () => {
    const r = recorder();
    const text = Array.from({ length: 60 }, () => "x".repeat(99)).join("\n");
    await deliver({}, { text }, { send: r.send });
    assert.ok(r.sent.length >= 3);
    assert.deepEqual(
        r.sent.map((m) => m.first),
        r.sent.map((_, i) => i === 0),
    );
    for (const m of r.sent) {
        assert.ok(m.content.length <= 2000);
        assert.equal(m.flags, 4);
    }
});

test("default send replies to replyTo first, then posts in the thread", async () => {
    const log = [];
    const thread = { send: async (p) => log.push(["thread", p.content]) };
    const replyTo = { reply: async (p) => log.push(["reply", p.content]) };
    await deliver(thread, { text: `${"a\n".repeat(1500)}end` }, { replyTo });
    assert.equal(log[0][0], "reply");
    assert.ok(log.slice(1).every(([who]) => who === "thread"));
});

test("a picture ends the message that introduces it", async () => {
    const r = recorder();
    const images = [
        {
            marker: "__INLINE_IMG_table_0__",
            url: "https://m/t.png",
            name: "table_0.png",
        },
    ];
    await deliver(
        {},
        { text: "intro\n__INLINE_IMG_table_0__\nafter", images },
        { send: r.send },
    );
    assert.equal(r.sent[0].content, "intro");
    assert.deepEqual(r.sent[0].files, [
        { attachment: "https://m/t.png", name: "table_0.png" },
    ]);
    assert.equal(r.sent[1].content, "after");
    assert.equal(r.sent[1].files, undefined);
});

test("an unreferenced picture still arrives, on the last message", async () => {
    const r = recorder();
    const images = [{ marker: "__M__", url: "https://m/t.png", name: "t.png" }];
    await deliver({}, { text: "hello", images }, { send: r.send });
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].files.length, 1);
});

test("at most 10 files per message, the rest in file-only messages", async () => {
    const r = recorder();
    const images = Array.from({ length: 12 }, (_, n) => ({
        marker: `__M${n}__`,
        url: `https://m/${n}.png`,
        name: `${n}.png`,
    }));
    await deliver({}, { text: "go", images }, { send: r.send });
    assert.deepEqual(
        r.sent.map((m) => m.files.length),
        [10, 2],
    );
    assert.equal(r.sent[1].content, undefined);
});

test("generic files ride on the first message only", async () => {
    const r = recorder();
    const text = `${"b\n".repeat(1500)}end`;
    await deliver({}, { text, files: [file(1)] }, { send: r.send });
    assert.equal(r.sent[0].files.length, 1);
    assert.ok(r.sent.slice(1).every((m) => !m.files));
});

test("an oversized code block is split into fenced messages", async () => {
    const r = recorder();
    const code = Array.from(
        { length: 300 },
        (_, i) => `const v${i} = ${i};`,
    ).join("\n");
    await deliver(
        {},
        { text: `see\n\`\`\`js\n${code}\n\`\`\`` },
        { send: r.send },
    );
    assert.equal(r.sent[0].content, "see");
    const blocks = r.sent.slice(1);
    assert.ok(blocks.length > 1);
    for (const m of blocks) {
        assert.ok(m.content.length <= 2000);
        assert.ok(m.content.startsWith("```js\n") && m.content.endsWith("```"));
    }
});

test("a small code block is kept whole inside its message", async () => {
    const r = recorder();
    await deliver({}, { text: "a\n```js\nx\n```\nb" }, { send: r.send });
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].content, "a\n```js\nx\n```\nb");
});

test("refused attachments fall back to their links", async () => {
    const sent = [];
    const send = async (p) => {
        if (p.files) throw new Error("too large");
        sent.push(p);
    };
    const images = [{ marker: "__M__", url: "https://m/t.png", name: "t.png" }];
    await deliver({}, { text: "hi\n__M__", images }, { send });
    assert.equal(sent[0].content, "hi\nhttps://m/t.png");
});

test("a single over-long line is cut, never sent oversize", async () => {
    const r = recorder();
    await deliver({}, { text: "z".repeat(4500) }, { send: r.send });
    assert.ok(r.sent.every((m) => m.content.length <= 2000));
    assert.equal(r.sent.map((m) => m.content).join("").length, 4500);
});
