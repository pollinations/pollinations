import { z } from "zod";

const MAX_BRACE_EXPANSIONS = 64;

// Normalize a POSIX or Windows-style path into segments for matching while
// leaving the caller's original string intact for the returned report.
function normalizePath(rawPath) {
    let normalized = rawPath.replace(/\\/g, "/").replace(/\/+/g, "/");
    while (normalized.startsWith("./")) normalized = normalized.slice(2);
    if (normalized.startsWith("/")) normalized = normalized.slice(1);
    if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    return normalized === "" ? [] : normalized.split("/");
}

// Single-level brace expansion ({a,b,c}) with a hard cap on total combinations
// so adversarial patterns cannot blow up memory or CPU. Respects backslash
// escapes and [...] character classes so braces inside them stay literal.
function expandBraces(pattern) {
    let results = [""];
    let inClass = false;
    let i = 0;

    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === "\\") {
            if (i + 1 >= pattern.length) {
                throw new Error(
                    `Dangling escape "\\" at end of pattern: ${pattern}`,
                );
            }
            const escaped = pattern.slice(i, i + 2);
            results = results.map((prefix) => prefix + escaped);
            i += 2;
            continue;
        }
        if (inClass) {
            if (ch === "]") inClass = false;
            results = results.map((prefix) => prefix + ch);
            i += 1;
            continue;
        }
        if (ch === "[") {
            inClass = true;
            results = results.map((prefix) => prefix + ch);
            i += 1;
            continue;
        }
        if (ch === "}") {
            throw new Error(`Unmatched "}" in pattern: ${pattern}`);
        }
        if (ch === "{") {
            const options = [];
            let current = "";
            let braceInClass = false;
            let closed = false;
            i += 1;

            while (i < pattern.length) {
                const c = pattern[i];
                if (c === "\\") {
                    if (i + 1 >= pattern.length) {
                        throw new Error(
                            `Dangling escape "\\" at end of pattern: ${pattern}`,
                        );
                    }
                    current += pattern.slice(i, i + 2);
                    i += 2;
                    continue;
                }
                if (braceInClass) {
                    if (c === "]") braceInClass = false;
                    current += c;
                    i += 1;
                    continue;
                }
                if (c === "[") {
                    braceInClass = true;
                    current += c;
                    i += 1;
                    continue;
                }
                if (c === "{") {
                    throw new Error(
                        `Nested brace expansion is not supported in pattern: ${pattern}`,
                    );
                }
                if (c === ",") {
                    options.push(current);
                    current = "";
                    i += 1;
                    continue;
                }
                if (c === "}") {
                    options.push(current);
                    closed = true;
                    i += 1;
                    break;
                }
                current += c;
                i += 1;
            }

            if (!closed) {
                throw new Error(`Unclosed "{" in pattern: ${pattern}`);
            }
            if (braceInClass) {
                throw new Error(`Unclosed "[" in pattern: ${pattern}`);
            }
            if (options.length === 1 && options[0] === "") {
                throw new Error(
                    `Empty brace group "{}" in pattern: ${pattern}`,
                );
            }
            if (results.length * options.length > MAX_BRACE_EXPANSIONS) {
                throw new Error(
                    `Brace expansion exceeds limit of ${MAX_BRACE_EXPANSIONS} in pattern: ${pattern}`,
                );
            }

            const next = [];
            for (const prefix of results) {
                for (const option of options) {
                    next.push(prefix + option);
                }
            }
            results = next;
            continue;
        }

        results = results.map((prefix) => prefix + ch);
        i += 1;
    }

    if (inClass) {
        throw new Error(`Unclosed "[" in pattern: ${pattern}`);
    }
    return results;
}

function readClassChar(chars, index, rawPattern) {
    if (chars[index] === "\\") {
        if (index + 1 >= chars.length) {
            throw new Error(
                `Dangling escape "\\" at end of pattern: ${rawPattern}`,
            );
        }
        return { ch: chars[index + 1], next: index + 2 };
    }
    return { ch: chars[index], next: index + 1 };
}

function parseCharClass(chars, startIndex, rawPattern) {
    let i = startIndex + 1;
    let negated = false;
    if (i < chars.length && (chars[i] === "!" || chars[i] === "^")) {
        negated = true;
        i += 1;
    }

    const items = [];
    while (i < chars.length && chars[i] !== "]") {
        if (chars[i] === "/") {
            throw new Error(
                `Character class cannot contain "/" in pattern: ${rawPattern}`,
            );
        }
        const first = readClassChar(chars, i, rawPattern);
        if (
            first.next < chars.length &&
            chars[first.next] === "-" &&
            first.next + 1 < chars.length &&
            chars[first.next + 1] !== "]"
        ) {
            const second = readClassChar(chars, first.next + 1, rawPattern);
            if (second.ch === "/") {
                throw new Error(
                    `Character class cannot contain "/" in pattern: ${rawPattern}`,
                );
            }
            const from = first.ch.codePointAt(0);
            const to = second.ch.codePointAt(0);
            if (from > to) {
                throw new Error(
                    `Invalid character range "${first.ch}-${second.ch}" in pattern: ${rawPattern}`,
                );
            }
            items.push({ type: "range", from, to });
            i = second.next;
        } else {
            items.push({ type: "char", value: first.ch });
            i = first.next;
        }
    }

    if (i >= chars.length || chars[i] !== "]") {
        throw new Error(`Unclosed "[" in pattern: ${rawPattern}`);
    }
    if (items.length === 0) {
        throw new Error(`Empty character class in pattern: ${rawPattern}`);
    }

    return { token: { type: "class", negated, items }, next: i + 1 };
}

function finalizeSegment(rawTokens) {
    // Only a bare "**" segment acts as a multi-segment globstar.
    if (
        rawTokens.length === 2 &&
        rawTokens[0].type === "star" &&
        rawTokens[1].type === "star"
    ) {
        return { type: "globstar" };
    }
    // Collapse consecutive "*" inside a single segment into one "*".
    const tokens = [];
    for (const token of rawTokens) {
        if (
            token.type === "star" &&
            tokens.length > 0 &&
            tokens[tokens.length - 1].type === "star"
        ) {
            continue;
        }
        tokens.push(token);
    }
    return {
        type: "segment",
        tokens,
        explicitDot:
            tokens.length > 0 &&
            tokens[0].type === "literal" &&
            tokens[0].value === ".",
    };
}

function compileExpandedPattern(expanded, rawPattern) {
    let trimmed = expanded;
    while (trimmed.startsWith("./")) trimmed = trimmed.slice(2);
    if (trimmed.startsWith("/")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("/") && !trimmed.endsWith("\\/")) {
        trimmed = trimmed.slice(0, -1);
    }

    const chars = Array.from(trimmed);
    const segments = [];
    let current = [];
    let i = 0;

    while (i < chars.length) {
        const ch = chars[i];
        if (ch === "/") {
            if (current.length > 0) {
                segments.push(finalizeSegment(current));
                current = [];
            }
            i += 1;
            continue;
        }
        if (ch === "\\") {
            if (i + 1 >= chars.length) {
                throw new Error(
                    `Dangling escape "\\" at end of pattern: ${rawPattern}`,
                );
            }
            current.push({ type: "literal", value: chars[i + 1] });
            i += 2;
            continue;
        }
        if (ch === "*") {
            current.push({ type: "star" });
            i += 1;
            continue;
        }
        if (ch === "?") {
            current.push({ type: "any" });
            i += 1;
            continue;
        }
        if (ch === "[") {
            const parsed = parseCharClass(chars, i, rawPattern);
            current.push(parsed.token);
            i = parsed.next;
            continue;
        }
        current.push({ type: "literal", value: ch });
        i += 1;
    }

    if (current.length > 0) {
        segments.push(finalizeSegment(current));
    }

    // Collapse adjacent globstars so "**/**" behaves identically to "**".
    const collapsed = [];
    for (const seg of segments) {
        if (
            seg.type === "globstar" &&
            collapsed.length > 0 &&
            collapsed[collapsed.length - 1].type === "globstar"
        ) {
            continue;
        }
        collapsed.push(seg);
    }
    return collapsed;
}

function compileRule(rawPattern) {
    const negated = rawPattern.startsWith("!");
    const body = negated ? rawPattern.slice(1) : rawPattern;
    if (body.length === 0) {
        throw new Error(`Empty pattern after "!" in: ${rawPattern}`);
    }
    const expanded = expandBraces(body);
    const variants = expanded.map((variant) =>
        compileExpandedPattern(variant, rawPattern),
    );
    return { raw: rawPattern, negated, variants };
}

function inCodeRange(str, from, to) {
    const code = str.codePointAt(0);
    return code !== undefined && code >= from && code <= to;
}

function matchToken(token, ch, caseSensitive) {
    if (token.type === "any") return true;
    if (token.type === "literal") {
        return caseSensitive
            ? ch === token.value
            : ch.toLowerCase() === token.value.toLowerCase();
    }
    let hit = false;
    for (const item of token.items) {
        if (item.type === "char") {
            if (
                caseSensitive
                    ? ch === item.value
                    : ch.toLowerCase() === item.value.toLowerCase()
            ) {
                hit = true;
                break;
            }
        } else if (
            inCodeRange(ch, item.from, item.to) ||
            (!caseSensitive &&
                (inCodeRange(ch.toLowerCase(), item.from, item.to) ||
                    inCodeRange(ch.toUpperCase(), item.from, item.to)))
        ) {
            hit = true;
            break;
        }
    }
    return token.negated ? !hit : hit;
}

// Polynomial-time DP matcher for a single path segment (no regex backtracking).
function matchSegment(segment, text, options) {
    if (!options.dot && text.startsWith(".") && !segment.explicitDot) {
        return false;
    }
    const chars = Array.from(text);
    const n = chars.length;
    let dp = new Uint8Array(n + 1);
    dp[0] = 1;

    for (const token of segment.tokens) {
        const next = new Uint8Array(n + 1);
        if (token.type === "star") {
            next[0] = dp[0];
            for (let j = 1; j <= n; j += 1) {
                next[j] = dp[j] || next[j - 1] ? 1 : 0;
            }
        } else {
            for (let j = 1; j <= n; j += 1) {
                if (
                    dp[j - 1] &&
                    matchToken(token, chars[j - 1], options.caseSensitive)
                ) {
                    next[j] = 1;
                }
            }
        }
        dp = next;
    }
    return dp[n] === 1;
}

// Segment-level DP matcher handling "**" across zero or more path segments.
function matchVariant(patternSegments, pathSegments, options) {
    const n = pathSegments.length;
    let dp = new Uint8Array(n + 1);
    dp[0] = 1;

    for (const seg of patternSegments) {
        const next = new Uint8Array(n + 1);
        if (seg.type === "globstar") {
            next[0] = dp[0];
            for (let j = 1; j <= n; j += 1) {
                if (dp[j]) {
                    next[j] = 1;
                } else if (
                    next[j - 1] &&
                    (options.dot || !pathSegments[j - 1].startsWith("."))
                ) {
                    next[j] = 1;
                }
            }
        } else {
            for (let j = 1; j <= n; j += 1) {
                if (
                    dp[j - 1] &&
                    matchSegment(seg, pathSegments[j - 1], options)
                ) {
                    next[j] = 1;
                }
            }
        }
        dp = next;
    }
    return dp[n] === 1;
}

export const globTools = [
    [
        "evaluate_glob",
        "Evaluate glob patterns against a list of POSIX-style file paths, locally. Supports *, **, ?, character classes ([abc], [a-z], [!a-z]), single-level brace expansion ({a,b,c}, up to 64 expansions), and leading ! negation with gitignore-style last-matching-rule-wins semantics. Normalizes leading ./ and backslashes in paths while returning the original path strings split into matched, unmatched, and per-path results with the deciding pattern. Rejects malformed patterns; no network or model calls.",
        {
            patterns: z
                .array(z.string().min(1).max(500))
                .min(1)
                .max(50)
                .describe(
                    "Ordered glob patterns (1–50, up to 500 chars each). Prefix a pattern with ! to exclude matching paths; the last matching rule wins.",
                ),
            paths: z
                .array(z.string().min(1).max(2000))
                .min(1)
                .max(200)
                .describe(
                    "POSIX-style paths to test (1–200). Leading ./ and \\ separators are normalized when matching.",
                ),
            dot: z
                .boolean()
                .default(false)
                .describe(
                    "Whether *, **, and ? match leading dot segments (dotfiles) without an explicit leading . in the pattern.",
                ),
            case_sensitive: z
                .boolean()
                .default(true)
                .describe("Whether matching is case-sensitive."),
        },
        ({ patterns, paths, dot, case_sensitive }) => {
            const rules = patterns.map(compileRule);
            const options = { dot, caseSensitive: case_sensitive };
            const matched = [];
            const unmatched = [];
            const results = [];

            for (const path of paths) {
                const pathSegments = normalizePath(path);
                let isMatched = false;
                let matchedBy = null;

                for (const rule of rules) {
                    if (
                        rule.variants.some((variant) =>
                            matchVariant(variant, pathSegments, options),
                        )
                    ) {
                        isMatched = !rule.negated;
                        matchedBy = rule.raw;
                    }
                }

                if (isMatched) matched.push(path);
                else unmatched.push(path);
                results.push({ path, matched: isMatched, matchedBy });
            }

            return { matched, unmatched, results };
        },
    ],
];
