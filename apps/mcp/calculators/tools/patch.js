import { z } from "zod";
import { splitLines } from "./diff.js";

// @@ -oldStart,oldCount +newStart,newCount @@; an omitted count means 1.
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Parse the hunks of a unified diff. Only the old side is needed to apply a
// patch: the new line numbers describe the result, which the hunk body builds.
function parse(diff) {
    const lines = diff.split("\n");
    // diff_text returns hunks joined without a trailing newline; drop the empty
    // element a hand-written diff with one would produce.
    if (lines[lines.length - 1] === "") lines.pop();

    const hunks = [];
    let current;
    for (const [index, line] of lines.entries()) {
        const where = `diff line ${index + 1}`;
        // patch(1) file headers carry no information for a single text; accept
        // them only before the first hunk so a deletion of "-- x" is not eaten.
        if (
            current === undefined &&
            (line.startsWith("--- ") || line.startsWith("+++ "))
        )
            continue;
        if (line.startsWith("@@")) {
            const match = HUNK.exec(line);
            if (match === null)
                throw new Error(
                    `${where}: expected a hunk header such as "@@ -1,2 +1,2 @@", found ${JSON.stringify(line)}.`,
                );
            current = {
                number: hunks.length + 1,
                oldStart: Number(match[1]),
                oldCount: match[2] === undefined ? 1 : Number(match[2]),
                newCount: match[4] === undefined ? 1 : Number(match[4]),
                lines: [],
            };
            hunks.push(current);
            continue;
        }
        if (current === undefined)
            throw new Error(
                `${where} is outside a hunk: ${JSON.stringify(line)}. Start the diff with a @@ header.`,
            );
        if (line.startsWith("\\")) {
            const previous = current.lines[current.lines.length - 1];
            if (previous === undefined)
                throw new Error(
                    `${where}: the no-newline marker does not follow a line.`,
                );
            previous.newline = false;
            continue;
        }
        const type = line[0];
        if (type !== " " && type !== "+" && type !== "-")
            throw new Error(
                `${where} must start with a space, + or -: ${JSON.stringify(line)}.`,
            );
        current.lines.push({ type, text: line.slice(1), newline: true });
    }

    for (const hunk of hunks) {
        const addedLines = hunk.lines.filter(
            (line) => line.type === "+",
        ).length;
        const removedLines = hunk.lines.filter(
            (line) => line.type === "-",
        ).length;
        const oldLines = hunk.lines.length - addedLines;
        const newLines = hunk.lines.length - removedLines;
        if (oldLines !== hunk.oldCount || newLines !== hunk.newCount)
            throw new Error(
                `hunk ${hunk.number} declares ${hunk.oldCount} old and ${hunk.newCount} new lines, but its body has ${oldLines} and ${newLines}.`,
            );
    }
    return hunks;
}

function apply(before, hunks) {
    const out = [];
    let cursor = 0;
    let added = 0;
    let removed = 0;

    for (const hunk of hunks) {
        // An empty old side names the line the insertion follows; otherwise the
        // start is 1-based.
        const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
        if (start < cursor)
            throw new Error(
                `hunk ${hunk.number} starts at line ${start + 1}, before the previous hunk ends.`,
            );
        if (start > before.length)
            throw new Error(
                `hunk ${hunk.number} starts past the end of the text, which has ${before.length} lines.`,
            );
        while (cursor < start) out.push(before[cursor++]);

        let position = start;
        for (const line of hunk.lines) {
            if (line.type === "+") {
                out.push({ text: line.text, newline: line.newline });
                added++;
                continue;
            }
            const existing = before[position];
            if (existing === undefined)
                throw new Error(
                    `hunk ${hunk.number} expects more lines than the text has at line ${position + 1}.`,
                );
            if (
                existing.text !== line.text ||
                existing.newline !== line.newline
            )
                throw new Error(
                    `hunk ${hunk.number} does not apply at line ${position + 1}: the diff expects ${describe(line)}, but the text has ${describe(existing)}.`,
                );
            if (line.type === "-") removed++;
            else out.push(existing);
            position++;
        }
        cursor = position;
    }
    while (cursor < before.length) out.push(before[cursor++]);

    return {
        // Each line carries its own terminator, so the last line may end without
        // one without any special case.
        text: out
            .map((line) => line.text + (line.newline ? "\n" : ""))
            .join(""),
        added,
        removed,
        hunks: hunks.length,
    };
}

function describe(line) {
    return `${JSON.stringify(line.text)}${line.newline ? "" : " without a newline"}`;
}

export const patchTools = [
    [
        "apply_diff",
        "Apply a unified diff to text, locally, and return the patched text. Takes the hunks diff_text returns, with optional ---/+++ file headers and the no-newline marker. The diff must match the text exactly at the line numbers it names; a context or removed line that does not match is rejected with the hunk and line instead of being applied at a guessed offset. Returns the text plus the added and removed line counts and the number of hunks applied; no network or model calls.",
        {
            before: z
                .string()
                .max(200000)
                .describe("The original text the diff was made against."),
            // diff_text can emit both sides of two 200k texts plus their
            // prefixes, so a diff larger than either input is still a valid
            // round trip and must not be rejected here.
            diff: z
                .string()
                .max(500000)
                .describe(
                    "Unified diff hunks, as diff_text returns them. An empty diff returns the text unchanged.",
                ),
        },
        ({ before, diff }) => {
            const lines = splitLines(before);
            if (lines.length > 2000)
                throw new Error(
                    `the text has ${lines.length} lines, at most 2000 are accepted.`,
                );
            return apply(lines, parse(diff));
        },
    ],
];
