import { z } from "zod";

// A JSONPath query evaluator for the RFC 9535 core subset, exact over plain
// JSON values. Hosted agents have no shell, so they cannot reach for jq;
// this answers the question in one tool call instead of shipping a whole
// document back into context. Comparisons are type-strict the way the RFC
// says: '5' does not equal 5, and ordering across types is false.

const MAX_JSON = 1000000;

function makeError(message) {
    return new Error(message);
}

// Canonical RFC 9535 path form for a match: $['name'][2], always bracket
// style, with ' and \ escaped, so every path is unambiguous.
function canonicalName(name) {
    return `['${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`;
}

function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        return a.every((item, i) => deepEqual(item, b[i]));
    }
    if (typeof a === "object") {
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        if (ka.length !== kb.length) return false;
        return ka.every((key) => key in b && deepEqual(a[key], b[key]));
    }
    return false;
}

// Quote-aware scan for the character closing a bracket or filter group, so
// strings containing ] ) , : never split the selector early. Only the ")"
// close tracks paren depth; a "]" scan ignores parens entirely.
function scanClose(s, i, close) {
    let quote = null;
    const start = i;
    let depth = 0;
    while (i < s.length) {
        const ch = s[i];
        if (quote) {
            if (ch === "\\") i += 1;
            else if (ch === quote) quote = null;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
        } else if (close === ")" && ch === "(") {
            depth += 1;
        } else if (close === ")" && ch === ")") {
            if (depth === 0) return { end: i, inner: s.slice(start, i) };
            depth -= 1;
        } else if (ch === close) {
            return { end: i, inner: s.slice(start, i) };
        }
        i += 1;
    }
    throw makeError(`unclosed '${close}' in path at position ${start}.`);
}

function unquote(text) {
    let out = "";
    let i = 1;
    while (i < text.length - 1) {
        if (text[i] === "\\" && i + 1 < text.length - 1) {
            const next = text[i + 1];
            out +=
                next === "n"
                    ? "\n"
                    : next === "t"
                      ? "\t"
                      : next === "r"
                        ? "\r"
                        : next;
            i += 2;
        } else {
            out += text[i];
            i += 1;
        }
    }
    if (text[0] !== text[text.length - 1] || text.length < 2)
        throw makeError(`bad quoted string ${JSON.stringify(text)}.`);
    return out;
}

function parseInteger(text, what) {
    if (!/^[+-]?\d+$/.test(text))
        throw makeError(`${what} ${JSON.stringify(text)} is not an integer.`);
    return Number(text);
}

// Selector segment shapes, evaluated over {value, path} nodes:
// child (names or indexes), wild, index, slice, desc (name or wild), filter.
function parseBracket(s, i) {
    const { end, inner } = scanClose(s, i + 1, "]");
    const body = inner.trim();
    if (body === "") throw makeError(`empty bracket selector at ${i}.`);
    if (body === "*") return { end, seg: { type: "wild" } };
    if (body.startsWith("?(") && body.endsWith(")")) {
        return {
            end,
            seg: { type: "filter", expr: parseExpr(body.slice(2, -1)) },
        };
    }
    if (/^[\s\d:+-]+$/.test(body) && body.includes(":")) {
        const parts = body.split(":");
        if (parts.length > 3)
            throw makeError(`bad slice ${JSON.stringify(body)}.`);
        const step =
            parts[2] !== undefined && parts[2].trim() !== ""
                ? parseInteger(parts[2].trim(), "slice step")
                : 1;
        if (step === 0) throw makeError("slice step 0 is not allowed.");
        return {
            end,
            seg: {
                type: "slice",
                start:
                    parts[0].trim() === ""
                        ? null
                        : parseInteger(parts[0].trim(), "slice start"),
                end:
                    parts[1].trim() === ""
                        ? null
                        : parseInteger(parts[1].trim(), "slice end"),
                step,
            },
        };
    }
    // Union or single selector: quoted names and/or integers separated by commas.
    const items = [];
    let quote = null;
    let item = "";
    for (let j = 0; j < body.length; j += 1) {
        const ch = body[j];
        if (quote) {
            item += ch;
            if (ch === "\\") {
                item += body[j + 1] ?? "";
                j += 1;
            } else if (ch === quote) quote = null;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            item += ch;
        } else if (ch === ",") {
            items.push(item.trim());
            item = "";
        } else item += ch;
    }
    items.push(item.trim());
    const selectors = items.map((item) => {
        if (
            (item.startsWith("'") && item.endsWith("'")) ||
            (item.startsWith('"') && item.endsWith('"'))
        )
            return { kind: "name", name: unquote(item) };
        return { kind: "index", index: parseInteger(item, "array index") };
    });
    return { end, seg: { type: "child", selectors } };
}

// A template is parsed once into segments; the segment list is also reused
// for filter operands like @.a.b[0], where parsing starts at '@'.
function parseTemplate(s, startAt, rootDollar, lenient = false) {
    let i = startAt;
    if (rootDollar) {
        if (s[i] !== "$") throw makeError("path must start with '$'.");
        i += 1;
    } else {
        if (s[i] !== "@") throw makeError("relative path must start with '@'.");
        i += 1;
    }
    const segs = [];
    while (i < s.length) {
        const ch = s[i];
        if (ch === "." && s[i + 1] === ".") {
            i += 2;
            if (s[i] === "*") {
                segs.push({ type: "desc", wild: true });
                i += 1;
            } else if (s[i] === "[") {
                const parsed = parseBracket(s, i);
                if (
                    parsed.seg.type !== "child" ||
                    parsed.seg.selectors.length !== 1 ||
                    parsed.seg.selectors[0].kind !== "name"
                )
                    throw makeError(
                        "a descendant bracket selector must be one quoted name.",
                    );
                segs.push({ type: "desc", name: parsed.seg.selectors[0].name });
                i = parsed.end + 1;
            } else {
                const dot = /^\w+/.exec(s.slice(i));
                if (!dot)
                    throw makeError(`bad descendant name at position ${i}.`);
                segs.push({ type: "desc", name: dot[0] });
                i += dot[0].length;
            }
        } else if (ch === ".") {
            i += 1;
            if (s[i] === "*") {
                segs.push({ type: "wild" });
                i += 1;
            } else {
                const dot = /^\w+/.exec(s.slice(i));
                if (!dot) throw makeError(`bad name at position ${i}.`);
                segs.push({
                    type: "child",
                    selectors: [{ kind: "name", name: dot[0] }],
                });
                i += dot[0].length;
            }
        } else if (ch === "[") {
            const parsed = parseBracket(s, i);
            segs.push(parsed.seg);
            i = parsed.end + 1;
        } else {
            // Inside a filter operand like @.price <= 12 the path ends where
            // the comparison begins; as a main path that is an error.
            if (lenient) break;
            throw makeError(
                `unexpected character ${JSON.stringify(ch)} at position ${i}.`,
            );
        }
    }
    return { segs, end: i };
}

// Filter expressions: comparisons and existence tests joined by && and ||
// and grouped with parentheses. && binds tighter than ||.
function parseExpr(s) {
    let i = 0;
    function skipWs() {
        while (i < s.length && /\s/.test(s[i])) i += 1;
    }
    function parseOr() {
        let left = parseAnd();
        for (;;) {
            skipWs();
            if (s[i] === "|" && s[i + 1] === "|") {
                i += 2;
                left = { type: "or", left, right: parseAnd() };
            } else return left;
        }
    }
    function parseAnd() {
        let left = parsePrimary();
        for (;;) {
            skipWs();
            if (s[i] === "&" && s[i + 1] === "&") {
                i += 2;
                left = { type: "and", left, right: parsePrimary() };
            } else return left;
        }
    }
    function parsePrimary() {
        skipWs();
        if (s[i] === "(") {
            i += 1;
            const inner = parseOr();
            skipWs();
            if (s[i] !== ")")
                throw makeError("unclosed '(' in filter expression.");
            i += 1;
            return inner;
        }
        const left = parseOperand();
        skipWs();
        const op = /^(==|!=|<=|>=|<|>)/.exec(s.slice(i));
        if (!op) {
            // No operator: existence test. The operand is true when it names
            // something that exists and is not null or false (RFC 9535).
            return { type: "exists", operand: left };
        }
        i += op[0].length;
        skipWs();
        const right = parseOperand();
        return { type: "cmp", op: op[0], left, right };
    }
    function parseOperand() {
        skipWs();
        const ch = s[i];
        if (ch === "@") {
            const { segs, end } = parseTemplate(s, i, false, true);
            i = end;
            return { type: "path", segs };
        }
        if (ch === "'" || ch === '"') {
            let j = i + 1;
            while (j < s.length) {
                if (s[j] === "\\") j += 2;
                else if (s[j] === ch) break;
                else j += 1;
            }
            if (j >= s.length) throw makeError("unclosed string in filter.");
            const text = s.slice(i, j + 1);
            i = j + 1;
            return { type: "literal", value: unquote(text) };
        }
        const keyword = /^(true|false|null)/.exec(s.slice(i));
        if (keyword) {
            i += keyword[0].length;
            return {
                type: "literal",
                value:
                    keyword[0] === "true"
                        ? true
                        : keyword[0] === "false"
                          ? false
                          : null,
            };
        }
        const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
        if (number) {
            i += number[0].length;
            return { type: "literal", value: Number(number[0]) };
        }
        throw makeError(`bad filter operand at position ${i}.`);
    }
    const expr = parseOr();
    skipWs();
    if (i < s.length)
        throw makeError(
            `unexpected ${JSON.stringify(s[i])} in filter at position ${i}.`,
        );
    return expr;
}

function resolvePath(node, segs) {
    let nodes = [node];
    for (const seg of segs) nodes = applySegment(nodes, seg);
    return nodes.map(({ value }) => value);
}

// Operands resolve to nodelists: a literal is a singleton, a path is every
// node it names (none when the path misses, RFC "Nothing").
function operandNodes(node, operand) {
    if (operand.type === "path") return resolvePath(node, operand.segs);
    return [operand.value];
}

// RFC 9535 compares nodelists existentially: == is true when some pair is
// deep-equal, != when some pair differs, ordering when some same-type pair
// satisfies it. Nothing == Nothing is true; Nothing against anything else
// is false for == and ordering, true for !=.
function compareNodelists(op, left, right) {
    const empty = left.length === 0 || right.length === 0;
    if (op === "==")
        return empty
            ? left.length === 0 && right.length === 0
            : left.some((x) => right.some((y) => deepEqual(x, y)));
    if (op === "!=")
        return empty
            ? left.length !== right.length
            : left.some((x) => right.some((y) => !deepEqual(x, y)));
    if (empty) return false;
    const sameType = (x, y) =>
        (typeof x === "number" &&
            typeof y === "number" &&
            !Number.isNaN(x) &&
            !Number.isNaN(y)) ||
        (typeof x === "string" && typeof y === "string");
    return left.some((x) =>
        right.some((y) => {
            if (!sameType(x, y)) return false;
            if (op === "<") return x < y;
            if (op === "<=") return x <= y;
            if (op === ">") return x > y;
            return x >= y;
        }),
    );
}

function evalExpr(node, expr) {
    if (expr.type === "or")
        return evalExpr(node, expr.left) || evalExpr(node, expr.right);
    if (expr.type === "and")
        return evalExpr(node, expr.left) && evalExpr(node, expr.right);
    if (expr.type === "exists") {
        // Existence test: true when the operand names something that exists
        // and is neither null nor false (RFC 9535 logical operand rules).
        const found = resolvePath(node, expr.operand.segs);
        return found.length > 0 && found[0] !== null && found[0] !== false;
    }
    return compareNodelists(
        expr.op,
        operandNodes(node, expr.left),
        operandNodes(node, expr.right),
    );
}

function applySegment(nodes, seg) {
    const out = [];
    for (const node of nodes) {
        const { value, path } = node;
        if (seg.type === "child") {
            for (const sel of seg.selectors) {
                if (sel.kind === "name") {
                    if (
                        value !== null &&
                        !Array.isArray(value) &&
                        typeof value === "object" &&
                        sel.name in value
                    )
                        out.push({
                            value: value[sel.name],
                            path: `${path}${canonicalName(sel.name)}`,
                        });
                } else {
                    const i =
                        sel.index < 0
                            ? sel.index +
                              (Array.isArray(value) ? value.length : 0)
                            : sel.index;
                    if (Array.isArray(value) && i >= 0 && i < value.length)
                        out.push({
                            value: value[i],
                            path: `${path}[${sel.index}]`,
                        });
                }
            }
        } else if (seg.type === "wild") {
            if (Array.isArray(value)) {
                value.forEach((item, i) =>
                    out.push({ value: item, path: `${path}[${i}]` }),
                );
            } else if (value !== null && typeof value === "object") {
                for (const [name, item] of Object.entries(value))
                    out.push({
                        value: item,
                        path: `${path}${canonicalName(name)}`,
                    });
            }
        } else if (seg.type === "index") {
            if (Array.isArray(value)) {
                const i = seg.index < 0 ? seg.index + value.length : seg.index;
                if (i >= 0 && i < value.length)
                    out.push({
                        value: value[i],
                        path: `${path}[${seg.index}]`,
                    });
            }
        } else if (seg.type === "slice") {
            if (Array.isArray(value)) {
                const len = value.length;
                const step = seg.step;
                const norm = (v, limit) =>
                    v === null
                        ? step > 0
                            ? v === null
                                ? limit
                                : 0
                            : -1
                        : v < 0
                          ? v + len
                          : v;
                const start = norm(
                    seg.start ?? (step > 0 ? 0 : len - 1),
                    step > 0 ? 0 : len,
                );
                const end = norm(
                    seg.end ?? (step > 0 ? len : -1 - len),
                    step > 0 ? len : -1,
                );
                if (step > 0) {
                    for (
                        let i = Math.max(start, 0);
                        i < Math.min(end, len);
                        i += step
                    )
                        out.push({ value: value[i], path: `${path}[${i}]` });
                } else {
                    for (
                        let i = Math.min(start, len - 1);
                        i > Math.max(end, -1);
                        i += step
                    )
                        out.push({ value: value[i], path: `${path}[${i}]` });
                }
            }
        } else if (seg.type === "desc") {
            // Apply the selector at every node of the subtree, in document order.
            function walk(current, currentPath) {
                if (Array.isArray(current)) {
                    current.forEach((item, i) => {
                        if (seg.wild)
                            out.push({
                                value: item,
                                path: `${currentPath}[${i}]`,
                            });
                        walk(item, `${currentPath}[${i}]`);
                    });
                } else if (current !== null && typeof current === "object") {
                    for (const [name, item] of Object.entries(current)) {
                        const itemPath = `${currentPath}${canonicalName(name)}`;
                        if (!seg.wild && name === seg.name)
                            out.push({ value: item, path: itemPath });
                        walk(item, itemPath);
                    }
                }
            }
            if (
                !seg.wild &&
                value !== null &&
                !Array.isArray(value) &&
                typeof value === "object" &&
                seg.name in value
            )
                out.push({
                    value: value[seg.name],
                    path: `${path}${canonicalName(seg.name)}`,
                });
            walk(value, path);
        } else if (seg.type === "filter") {
            const children = [];
            if (Array.isArray(value)) {
                value.forEach((item, i) =>
                    children.push({ value: item, path: `${path}[${i}]` }),
                );
            } else if (value !== null && typeof value === "object") {
                for (const [name, item] of Object.entries(value))
                    children.push({
                        value: item,
                        path: `${path}${canonicalName(name)}`,
                    });
            }
            for (const child of children)
                if (evalExpr(child, seg.expr)) out.push(child);
        }
    }
    return out;
}

export const jsonPathTools = [
    [
        "json_path",
        "Query a JSON document with a JSONPath expression (RFC 9535 core subset) and get every match, no jq or shell needed — hosted agents and web sandboxes can use it on any JSON string. Supports child access .name or ['name'], wildcards .*, array indexes with negatives [-1], slices [start:end:step], unions ['a',0], descendant searches ..name and ..*, and filter expressions like [?(@.price < 10 && @.kind == 'book')] with ==, !=, <, <=, >, >= over numbers and strings, true/false/null, and existence tests such as [?(@.isbn)]. Comparisons are type-strict as the RFC requires: '5' does not equal 5, and ordering across types is false. Returns {count, matches}; with paths: true also returns each match's canonical RFC path ($['store'][2]). Input is one JSON value up to 1 MB; the expression must start with $. Dot names cover ASCII letters, digits and underscore; names with hyphens, spaces or other characters go in quotes.",
        {
            json: z
                .string()
                .min(1)
                .max(MAX_JSON)
                .describe(
                    'A JSON document, for example \'{"store":{"book":[{"price":8}]}}\'.',
                ),
            path: z
                .string()
                .min(2)
                .max(4096)
                .describe(
                    "A JSONPath expression starting with $, for example '$.store.book[?(@.price < 10)].title'.",
                ),
            paths: z
                .boolean()
                .optional()
                .describe(
                    "Set true to also return each match's canonical path.",
                ),
        },
        ({ json, path, paths }) => {
            let document;
            try {
                document = JSON.parse(json);
            } catch (error) {
                throw makeError(`json is not valid JSON: ${error.message}`);
            }
            const { segs } = parseTemplate(path, 0, true);
            let nodes = [{ value: document, path: "$" }];
            for (const seg of segs) nodes = applySegment(nodes, seg);
            const result = {
                count: nodes.length,
                matches: nodes.map(({ value }) => value),
            };
            if (paths) result.paths = nodes.map(({ path: p }) => p);
            return result;
        },
    ],
];
