import { z } from "zod";

// Regex helpers for agents: run a pattern against text and get every match
// with its position and groups, or read a pattern back as plain language.
// Both run on the JS RegExp engine, so results match what agents see in
// Node, browsers and most editors without a second regex dialect to learn.

const MAX_MATCHES = 100;
const VALID_FLAGS = "dgimsuvy";

// Escape sequences inside a character class that mean more than one character.
const CLASS_ESCAPES = {
    d: "a digit",
    w: "a word character",
    s: "whitespace",
    D: "a non-digit",
    W: "a non-word character",
    S: "non-whitespace",
};

// Escape sequences outside a character class.
const ESCAPE_MEANINGS = {
    ...CLASS_ESCAPES,
    b: "a word boundary",
    B: "a non-word boundary",
    n: "a line break",
    r: "a carriage return",
    t: "a tab",
    f: "a form feed",
    v: "a vertical tab",
};

function checkFlags(flags) {
    const invalid = [...new Set(flags)].filter((f) => !VALID_FLAGS.includes(f));
    if (invalid.length > 0) {
        throw new Error(
            `Unsupported flags: ${invalid.join(", ")} (allowed: ${VALID_FLAGS.split("").join(", ")}).`,
        );
    }
}

function toMatch(match) {
    // Named groups first, then numbered ones, so callers can pick either.
    const groups = { ...match.groups };
    for (let g = 1; g < match.length; g += 1) {
        groups[String(g)] = match[g] ?? null;
    }
    return {
        index: match.index,
        length: match[0].length,
        match: match[0],
        groups,
    };
}

// One plain-language phrase per character-class body, e.g. "a-z0-9_"
// becomes "characters from a to z, characters from 0 to 9, or the literal
// character "_" ".
function describeClassBody(body) {
    const pieces = [];
    let i = 0;
    while (i < body.length) {
        const ch = body[i];
        if (ch === "\\" && i + 1 < body.length) {
            const next = body[i + 1];
            pieces.push(
                CLASS_ESCAPES[next] || `the literal character "${next}"`,
            );
            i += 2;
            continue;
        }
        if (i + 2 < body.length && body[i + 1] === "-" && body[i + 2] !== "]") {
            pieces.push(`characters from ${ch} to ${body[i + 2]}`);
            i += 3;
            continue;
        }
        pieces.push(`the literal character "${ch}"`);
        i += 1;
    }
    if (pieces.length === 0) return "nothing";
    if (pieces.length === 1) return pieces[0];
    return `${pieces.slice(0, -1).join(", ")}, or ${pieces[pieces.length - 1]}`;
}

export const regexTools = [
    [
        "regex_test",
        "Run a regular expression against text and return every match with its index, length and groups (named and numbered). Caps at 100 matches. Useful for validating patterns, extracting fields from logs or text, and checking matches before writing code, with no network or LLM call.",
        {
            pattern: z
                .string()
                .max(2000)
                .describe(
                    "The regular expression pattern, without surrounding delimiters.",
                ),
            flags: z
                .string()
                .max(10)
                .default("")
                .describe(
                    `Regex flags, any of ${VALID_FLAGS.split("").join(", ")} (default: none).`,
                ),
            text: z.string().max(100000).describe("The text to match against."),
        },
        ({ pattern, flags, text }) => {
            checkFlags(flags);
            let regex;
            try {
                // Force the global flag so exec can walk every match; the
                // reported flags keep the caller's original set.
                regex = new RegExp(
                    pattern,
                    flags.includes("g") ? flags : flags + "g",
                );
            } catch (err) {
                throw new Error(`Invalid regular expression: ${err.message}`);
            }
            const matches = [];
            let truncated = false;
            let match = regex.exec(text);
            while (match !== null) {
                if (matches.length >= MAX_MATCHES) {
                    truncated = true;
                    break;
                }
                matches.push(toMatch(match));
                // A zero-width match (e.g. /a*/) never advances lastIndex on
                // its own; step one character to avoid an infinite loop.
                if (match[0] === "") regex.lastIndex += 1;
                match = regex.exec(text);
            }
            return {
                pattern,
                flags,
                match_count: matches.length,
                truncated,
                matches,
            };
        },
    ],
    [
        "regex_explain",
        "Explain a regular expression in plain language: one entry per token, covering literals, character classes, quantifiers, groups, lookarounds, anchors and alternation, plus what each flag changes. Useful for reading patterns you did not write, or checking your understanding before editing them.",
        {
            pattern: z
                .string()
                .max(2000)
                .describe("The regular expression pattern to explain."),
            flags: z
                .string()
                .max(10)
                .default("")
                .describe(
                    `Regex flags to include (allowed: ${VALID_FLAGS.split("").join(", ")}).`,
                ),
        },
        ({ pattern, flags }) => {
            checkFlags(flags);
            const parts = [];
            let prev = null;
            const push = (token, meaning) => {
                prev = { token, meaning };
                parts.push(prev);
            };
            let i = 0;
            while (i < pattern.length) {
                const ch = pattern[i];
                const rest = pattern.slice(i + 1);
                switch (ch) {
                    case ".":
                        push(
                            ".",
                            flags.includes("s")
                                ? "any character, including line breaks"
                                : "any character except line breaks",
                        );
                        i += 1;
                        break;
                    case "^":
                        push(
                            "^",
                            flags.includes("m")
                                ? "the start of any line"
                                : "the start of the input",
                        );
                        i += 1;
                        break;
                    case "$":
                        push(
                            "$",
                            flags.includes("m")
                                ? "the end of any line"
                                : "the end of the input",
                        );
                        i += 1;
                        break;
                    case "|":
                        push("|", "alternation: matches either side");
                        i += 1;
                        break;
                    case "*":
                        push(
                            "*",
                            prev
                                ? `zero or more of ${prev.meaning}`
                                : "zero or more of the preceding element (none found)",
                        );
                        i += 1;
                        break;
                    case "+":
                        push(
                            "+",
                            prev
                                ? `one or more of ${prev.meaning}`
                                : "one or more of the preceding element (none found)",
                        );
                        i += 1;
                        break;
                    case "?":
                        push(
                            "?",
                            prev
                                ? `optional: zero or one of ${prev.meaning}`
                                : "optional: zero or one of the preceding element (none found)",
                        );
                        i += 1;
                        break;
                    case "{": {
                        const close = rest.indexOf("}");
                        const body = close === -1 ? "" : rest.slice(0, close);
                        const quant = /^(\d+)(?:,(\d*))?$/.exec(body);
                        if (quant) {
                            const [min, max] = quant.slice(1);
                            const what = prev
                                ? prev.meaning
                                : "the preceding element (none found)";
                            push(
                                `{${body}}`,
                                max === undefined
                                    ? `at least ${min} of ${what}`
                                    : max === ""
                                      ? `${min} or more of ${what}`
                                      : `between ${min} and ${max} of ${what}`,
                            );
                            i += close + 2;
                        } else {
                            push(`{`, "a literal brace (not a quantifier)");
                            i += 1;
                        }
                        break;
                    }
                    case "(": {
                        const named = /^([A-Za-z_$][\w$]*)>/.exec(rest);
                        if (rest.startsWith("?:")) {
                            push("(?:", "a non-capturing group");
                            i += 3;
                        } else if (rest.startsWith("?=")) {
                            push(
                                "(?=",
                                "a positive lookahead: what follows must match here",
                            );
                            i += 3;
                        } else if (rest.startsWith("?!")) {
                            push(
                                "(?!",
                                "a negative lookahead: what follows must not match here",
                            );
                            i += 3;
                        } else if (rest.startsWith("?<=")) {
                            push(
                                "(?<=",
                                "a positive lookbehind: what precedes must match here",
                            );
                            i += 4;
                        } else if (rest.startsWith("?<!")) {
                            push(
                                "(?<!",
                                "a negative lookbehind: what precedes must not match here",
                            );
                            i += 4;
                        } else if (named) {
                            push(
                                `(?<${named[1]}>`,
                                `a named capturing group "${named[1]}": keeps its match under that name`,
                            );
                            i += 3 + named[1].length + 1;
                        } else {
                            push(
                                "(",
                                "a capturing group: keeps its match as a numbered group",
                            );
                            i += 1;
                        }
                        break;
                    }
                    case ")":
                        push(")", "the end of the current group");
                        i += 1;
                        break;
                    case "[": {
                        const close = rest.indexOf("]");
                        if (close === -1) {
                            push("[", "an unterminated character class");
                            i += 1;
                            break;
                        }
                        const body = rest.slice(0, close);
                        const negated = body.startsWith("^");
                        const inner = negated ? body.slice(1) : body;
                        push(
                            `[${body}]`,
                            `${negated ? "any character except" : "any of"} ${describeClassBody(inner)}`,
                        );
                        i += close + 2;
                        break;
                    }
                    case "\\": {
                        const next = rest[0];
                        if (next === undefined) {
                            push("\\", "a trailing backslash");
                            break;
                        }
                        push(
                            `\\${next}`,
                            ESCAPE_MEANINGS[next] ||
                                `the literal character "${next}"`,
                        );
                        i += 2;
                        break;
                    }
                    default:
                        push(ch, `the literal character "${ch}"`);
                        i += 1;
                }
            }
            const flagMeanings = {
                d: "hasIndices: match start and end indices are recorded",
                g: "global: find every match, not just the first",
                i: "case-insensitive matching",
                m: "multiline: ^ and $ match each line, not the whole input",
                s: "dotall: . also matches line breaks",
                u: "unicode mode",
                v: "unicode set mode: richer character class syntax",
                y: "sticky: match only starting at the search position",
            };
            for (const f of new Set(flags)) {
                if (flagMeanings[f]) {
                    parts.push({ token: f, meaning: flagMeanings[f] });
                }
            }
            return { pattern, flags, parts };
        },
    ],
];
