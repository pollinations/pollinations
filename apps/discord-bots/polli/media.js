// Post-hoc reply rendering and long-message delivery, ported 1:1 from the old
// Python Polli (src/discord/media.py, src/bot.py send_long_message). Pictures
// are rendered by injected callbacks (the hosted `visuals` MCP Worker) instead
// of local libraries; every callback returns an image URL or throws.

import { DISCORD_MESSAGE_LIMIT } from "./context.js";

const SUPPRESS_EMBEDS = 4; // MessageFlags.SuppressEmbeds
const MAX_FILES = 10; // Discord's attachments-per-message cap
const MAX_VISUALS = MAX_FILES; // bounds billed browser renders per reply
const TABLE_PAGE_ROWS = 50;
const TABLE_MAX_COLUMNS = 12; // visuals Worker limit

// --- LaTeX -----------------------------------------------------------------

const LATEX_SYMBOLS = {
    "\\alpha": "α",
    "\\beta": "β",
    "\\gamma": "γ",
    "\\delta": "δ",
    "\\epsilon": "ε",
    "\\zeta": "ζ",
    "\\eta": "η",
    "\\theta": "θ",
    "\\iota": "ι",
    "\\kappa": "κ",
    "\\lambda": "λ",
    "\\mu": "μ",
    "\\nu": "ν",
    "\\xi": "ξ",
    "\\pi": "π",
    "\\rho": "ρ",
    "\\sigma": "σ",
    "\\tau": "τ",
    "\\upsilon": "υ",
    "\\phi": "φ",
    "\\chi": "χ",
    "\\psi": "ψ",
    "\\omega": "ω",
    "\\Gamma": "Γ",
    "\\Delta": "Δ",
    "\\Theta": "Θ",
    "\\Lambda": "Λ",
    "\\Xi": "Ξ",
    "\\Pi": "Π",
    "\\Sigma": "Σ",
    "\\Upsilon": "Υ",
    "\\Phi": "Φ",
    "\\Psi": "Ψ",
    "\\Omega": "Ω",
    "\\sum": "∑",
    "\\prod": "∏",
    "\\int": "∫",
    "\\partial": "∂",
    "\\nabla": "∇",
    "\\infty": "∞",
    "\\forall": "∀",
    "\\exists": "∃",
    "\\times": "×",
    "\\div": "÷",
    "\\pm": "±",
    "\\cdot": "⋅",
    "\\leq": "≤",
    "\\geq": "≥",
    "\\neq": "≠",
    "\\approx": "≈",
    "\\equiv": "≡",
    "\\sim": "∼",
    "\\perp": "⊥",
    "\\parallel": "∥",
    "\\leftarrow": "←",
    "\\rightarrow": "→",
    "\\Leftarrow": "⇐",
    "\\Rightarrow": "⇒",
    "\\leftrightarrow": "↔",
    "\\Leftrightarrow": "⇔",
};

const BLOCK_LATEX =
    /```(?:latex|tex)[^`]*?```|\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\}|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g;

/** @returns {string[]} the block-level LaTeX expressions in `text`, in order. */
export const extractBlockLatex = (text) => text.match(BLOCK_LATEX) ?? [];

// What the renderer is given: the formula without its delimiters or fence.
function formulaOf(expr) {
    let latex = expr.trim();
    if (latex.startsWith("```") && latex.endsWith("```")) {
        const lines = latex.split("\n");
        if (lines.length < 3) return null;
        latex = lines.slice(1, -1).join("\n");
    } else if (latex.startsWith("$$") && latex.endsWith("$$"))
        latex = latex.slice(2, -2);
    else if (latex.startsWith("\\[") && latex.endsWith("\\]"))
        latex = latex.slice(2, -2);
    return latex.trim() || null;
}

/** Inline `$...$` with LaTeX markup becomes plain Unicode; `$5` stays. */
export const inlineLatexToUnicode = (text) =>
    text.replace(/\$([^$\n]+?)\$/g, (whole, expr) => {
        if (!/[\\^_{}]/.test(expr)) return whole;
        let out = expr;
        for (const [command, symbol] of Object.entries(LATEX_SYMBOLS))
            out = out.replaceAll(command, symbol);
        return out.replaceAll("\\text", "").replace(/[{}]/g, "");
    });

/** 1.23456789123 becomes 1.2346... */
export const truncateDecimals = (text) =>
    text.replace(/\d+\.\d{8,}/g, (match) => {
        const short = Number(match).toFixed(4).replace(/0+$/, "");
        return `${short.endsWith(".") ? `${short}0` : short}...`;
    });

// --- Mermaid ---------------------------------------------------------------

const MERMAID_FENCE = /```mermaid[ \t]*\n([\s\S]*?)```/gi;

/** @returns {{match: string, source: string}[]} each ```mermaid fence. */
export const extractMermaidFences = (text) =>
    [...text.matchAll(MERMAID_FENCE)].map((m) => ({
        match: m[0],
        source: m[1].trim(),
    }));

// --- Tables ----------------------------------------------------------------

const splitRow = (line) => {
    let row = line.trim();
    if (row.startsWith("|")) row = row.slice(1);
    if (row.endsWith("|")) row = row.slice(0, -1);
    return row.split("|").map((cell) => cell.trim());
};

const alignment = (sep) =>
    sep.startsWith(":") && sep.endsWith(":")
        ? "center"
        : sep.endsWith(":")
          ? "right"
          : "left";

/**
 * Finds GitHub-style markdown tables (outside code fences) and swaps each for
 * `__TABLE_IMG_n__`.
 * @returns {{text: string, tables: {headers: string[], rows: string[][], alignments: string[]}[]}}
 */
export function extractTables(text) {
    const tables = [];
    const lines = text.split("\n");
    const out = [];
    let fenced = false;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i].trim();
        if (line.startsWith("```")) fenced = !fenced;
        const sep = lines[i + 1]?.trim();
        if (
            !fenced &&
            line.includes("|") &&
            sep?.includes("|") &&
            /^[|\-: \t]+$/.test(sep)
        ) {
            const headers = splitRow(line);
            const seps = splitRow(sep);
            if (seps.length === headers.length) {
                const rows = [];
                let j = i + 2;
                while (j < lines.length && lines[j].includes("|")) {
                    const row = splitRow(lines[j]);
                    if (row.length !== headers.length) break;
                    rows.push(row);
                    j++;
                }
                if (rows.length) {
                    out.push(`__TABLE_IMG_${tables.length}__`);
                    tables.push({
                        headers,
                        rows,
                        alignments: seps.map(alignment),
                    });
                    i = j;
                    continue;
                }
            }
        }
        out.push(lines[i]);
        i++;
    }
    return { text: out.join("\n"), tables };
}

// Aligned monospace table, the fallback when a picture cannot be made.
export function tableAsMarkdown(headers, rows) {
    const widths = headers.map((h, c) =>
        Math.max(h.length, ...rows.map((r) => (r[c] ?? "").length)),
    );
    const fmt = (cells) =>
        `| ${cells.map((c, k) => c.padEnd(widths[k])).join(" | ")} |`;
    return [
        fmt(headers),
        `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`,
        ...rows.map(fmt),
    ].join("\n");
}

const LINK = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)]+)/g;
const INLINE_MARKUP =
    /`([^`]+)`|\*\*\*([^*]+?)\*\*\*|\*\*([^*]+?)\*\*|\*([^*]+?)\*|__([^_]+?)__/g;

// The Worker draws cells as plain text: links become "[n] (domain)" with the
// URLs listed under the picture, and **bold**/`code` markers are dropped.
function plainCell(cell, links) {
    return cell
        .replace(LINK, (_, _label, md, bare) => {
            const url = md ?? bare;
            if (!links.includes(url)) links.push(url);
            let host = "";
            try {
                host = new URL(url).host.replace(/^www\./, "");
            } catch {
                // an unparseable URL keeps its number and loses the domain
            }
            return `[${links.indexOf(url) + 1}] (${host})`;
        })
        .replace(
            INLINE_MARKUP,
            (_, ...groups) => groups.find((g) => typeof g === "string") ?? "",
        );
}

// --- Code blocks -----------------------------------------------------------

/**
 * Splits a fenced code block into messages of at most `limit` characters,
 * each re-fenced with the same language, breaking only between lines (a
 * single line longer than the limit is cut).
 */
export function splitCodeBlocks(block, limit = DISCORD_MESSAGE_LIMIT) {
    const open = block.indexOf("\n");
    const language = open === -1 ? "" : block.slice(3, open).trim();
    let code = open === -1 ? block.replace(/^```/, "") : block.slice(open + 1);
    code = code.replace(/```$/, "");
    const prefix = language ? `\`\`\`${language}\n` : "```";
    const room = limit - prefix.length - 3;
    const lines = (code.match(/[^\n]*\n|[^\n]+$/g) ?? []).flatMap((line) =>
        line.length > room
            ? line.match(new RegExp(`[\\s\\S]{1,${room}}`, "g"))
            : [line],
    );
    const parts = [];
    let current = prefix;
    for (const line of lines) {
        if (current.length + line.length + 3 > limit) {
            parts.push(`${current}\`\`\``);
            current = prefix;
        }
        current += line;
    }
    if (current.length > prefix.length) parts.push(`${current}\`\`\``);
    return parts;
}

// --- Rendering -------------------------------------------------------------

/**
 * Replaces mermaid fences, markdown tables and block LaTeX with picture
 * markers (a line of `__INLINE_IMG_kind_n__`), then flattens inline LaTeX and
 * long decimals. A render that throws leaves readable text: the original
 * fence, an aligned code table, or a ```latex block.
 *
 * @param {string} text
 * @param {{
 *   renderTable?: (t: {title?: string, headers: string[], rows: string[][]}) => Promise<string>,
 *   renderDiagram?: (source: string) => Promise<string>,
 *   renderMath?: (t: {latex: string, displayMode: boolean}) => Promise<string>,
 * }} render each returns the hosted PNG URL
 * @returns {Promise<{text: string, images: {marker: string, url: string, name: string}[]}>}
 */
export async function renderVisuals(
    text,
    { renderTable, renderDiagram, renderMath } = {},
) {
    const images = [];
    // Returns the marker line on success, or null so the caller falls back.
    const attempt = async (kind, name, render) => {
        if (images.length >= MAX_VISUALS) return null;
        try {
            const url = await render();
            if (!url) return null;
            const marker = `__INLINE_IMG_${kind}_${images.length}__`;
            images.push({ marker, url, name });
            return marker;
        } catch (error) {
            console.error(`polli ${kind} render failed:`, error.message);
            return null;
        }
    };

    let out = text;
    for (const [idx, { match, source }] of extractMermaidFences(
        text,
    ).entries()) {
        if (!source || !renderDiagram) continue;
        const marker = await attempt("mermaid", `diagram_${idx}.png`, () =>
            renderDiagram(source),
        );
        if (marker) out = out.replace(match, () => `\n${marker}\n`);
    }

    const extracted = extractTables(out);
    out = extracted.text;
    for (const [idx, { headers, rows }] of extracted.tables.entries()) {
        const links = [];
        const h = headers.map((c) => plainCell(c, links));
        const r = rows.map((row) => row.map((c) => plainCell(c, links)));
        const pages = [];
        for (let k = 0; k < r.length; k += TABLE_PAGE_ROWS)
            pages.push(r.slice(k, k + TABLE_PAGE_ROWS));
        let body = "";
        if (renderTable && h.length <= TABLE_MAX_COLUMNS) {
            const drawn = [];
            for (const [p, page] of pages.entries()) {
                const suffix = pages.length > 1 ? `_${p + 1}` : "";
                const marker = await attempt(
                    "table",
                    `table_${idx}${suffix}.png`,
                    () =>
                        renderTable({
                            title:
                                pages.length > 1
                                    ? `Table (${p + 1}/${pages.length})`
                                    : undefined,
                            headers: h,
                            rows: page,
                        }),
                );
                if (!marker) break;
                drawn.push(marker);
            }
            if (drawn.length === pages.length) {
                body = `\n${drawn.join("\n")}\n`;
                if (links.length)
                    body += `**References:**\n${links.map((l) => `- ${l}`).join("\n")}\n`;
            } else {
                // No pictures of a half-drawn table; the text stands in.
                for (const marker of drawn)
                    images.splice(
                        images.findIndex((i) => i.marker === marker),
                        1,
                    );
            }
        }
        out = out.replace(
            `__TABLE_IMG_${idx}__`,
            () =>
                body ||
                `\n\`\`\`\n${tableAsMarkdown(headers, rows)}\n\`\`\`\n`,
        );
    }

    for (const [idx, expr] of extractBlockLatex(out).entries()) {
        const latex = formulaOf(expr);
        const marker =
            latex && renderMath
                ? await attempt("equation", `equation_${idx}.png`, () =>
                      renderMath({ latex, displayMode: true }),
                  )
                : null;
        out = out.replace(expr, () =>
            marker ? `\n${marker}\n` : `\n\`\`\`latex\n${expr.trim()}\n\`\`\`\n`,
        );
    }

    return { text: truncateDecimals(inlineLatexToUnicode(out)), images };
}

// --- Delivery --------------------------------------------------------------

// Lines packed into messages of at most `max` characters; an over-long line
// is cut rather than sent oversize.
function chunkLines(text, max) {
    const chunks = [];
    let current = "";
    for (const raw of text.split("\n")) {
        const pieces =
            raw.length > max - 1
                ? raw.match(new RegExp(`[\\s\\S]{1,${max - 1}}`, "g"))
                : [raw];
        for (const line of pieces) {
            if (current.length + line.length + 1 <= max) current += `${line}\n`;
            else {
                if (current) chunks.push(current.trim());
                current = `${line}\n`;
            }
        }
    }
    if (current) chunks.push(current.trim());
    return chunks.length ? chunks : [""];
}

/**
 * Sends a reply the way the old Polli did: messages of at most `max`
 * characters with embeds suppressed; the first is a reply to `replyTo`;
 * fenced code blocks stay whole or split line-safe; each rendered picture
 * ends the message that introduces it; at most 10 files per message, with
 * the overflow in follow-up file-only messages.
 *
 * @param {{send: Function}} thread
 * @param {{text: string, images?: {marker: string, url: string, name: string}[], files?: {attachment: string, name: string}[]}} reply
 *   `images` are renderVisuals' pictures; `files` ride on the first message.
 * @param {{send?: (payload: object, first: boolean) => Promise<unknown>, replyTo?: {reply: Function}, allowedMentions?: object, max?: number}} [options]
 */
export async function deliver(
    thread,
    { text, images = [], files = [] },
    { send, replyTo, allowedMentions, max = DISCORD_MESSAGE_LIMIT } = {},
) {
    const raw =
        send ??
        ((payload, first) =>
            first && replyTo ? replyTo.reply(payload) : thread.send(payload));
    // If Discord refuses the files, the links still reach the thread.
    const post = async (payload, first) => {
        const body = {
            ...payload,
            ...(allowedMentions && { allowedMentions }),
        };
        try {
            return await raw(body, first);
        } catch (error) {
            if (!body.files?.length) throw error;
            console.error("polli attachment failed:", error.message);
            return raw(
                {
                    content: [
                        body.content,
                        ...body.files.map((f) => f.attachment),
                    ]
                        .filter(Boolean)
                        .join("\n")
                        .slice(0, max),
                    flags: SUPPRESS_EMBEDS,
                    ...(allowedMentions && { allowedMentions }),
                },
                first,
            );
        }
    };

    const attachments = files.slice(0, MAX_FILES);
    const inline = new Map(images.map((image) => [image.marker, image]));
    let firstSent = false;

    const sendChunk = async (content, trailing = []) => {
        if (!content.trim() && !attachments.length && !trailing.length) return;
        const chunks = chunkLines(content, max);
        for (const [idx, chunk] of chunks.entries()) {
            let out = firstSent ? [] : attachments.splice(0, MAX_FILES);
            if (idx === chunks.length - 1 && trailing.length) {
                const room = MAX_FILES - out.length;
                out = [...out, ...trailing.slice(0, room)];
                attachments.push(...trailing.slice(room));
            }
            if (chunk || out.length)
                await post(
                    {
                        ...(chunk && { content: chunk, flags: SUPPRESS_EMBEDS }),
                        ...(out.length && { files: out }),
                    },
                    !firstSent,
                );
            firstSent = true;
        }
        while (attachments.length)
            await post({ files: attachments.splice(0, MAX_FILES) }, false);
    };
    const asFile = ({ url, name }) => ({ attachment: url, name });

    const lines = text.split("\n");
    let pending = [];
    for (let i = 0; i < lines.length; ) {
        const line = lines[i];
        const image = inline.get(line.trim());
        if (image) {
            inline.delete(line.trim());
            await sendChunk(pending.join("\n"), [asFile(image)]);
            pending = [];
            i++;
            continue;
        }
        if (line.trim().startsWith("```")) {
            const block = [line];
            i++;
            while (i < lines.length && !lines[i].trim().endsWith("```"))
                block.push(lines[i++]);
            if (i < lines.length) block.push(lines[i++]);
            const code = block.join("\n");
            const used = pending.length ? pending.join("\n").length + 1 : 0;
            if (used + code.length <= max) pending.push(...block);
            else {
                if (pending.length) {
                    await sendChunk(pending.join("\n"));
                    pending = [];
                }
                if (code.length > max) {
                    for (const part of splitCodeBlocks(code, max)) {
                        await post(
                            { content: part, flags: SUPPRESS_EMBEDS },
                            !firstSent,
                        );
                        firstSent = true;
                    }
                } else pending.push(...block);
            }
            continue;
        }
        pending.push(line);
        i++;
    }
    // A marker that never appeared in the text is still delivered, and so
    // are files when the reply was only an oversized code block.
    if (pending.length || inline.size || attachments.length)
        await sendChunk(pending.join("\n"), [...inline.values()].map(asFile));
}
