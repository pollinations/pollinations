// Per (thread, requester) record of the tool results behind earlier answers,
// replayed as tool data (never system text) so a follow-up cannot "correct" a
// verified claim from memory. Also the tool-loop guards. Ported from the old
// Python Polli (src/context/evidence.py, src/ai/client.py).

export const MAX_THREADS = 500;
export const MAX_ENTRIES = 8;
export const MAX_ARGS_CHARS = 300;
export const MAX_RESULT_CHARS = 1200;

const clip = (text, limit) =>
    text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
const serialize = (value) =>
    typeof value === "string"
        ? value
        : (JSON.stringify(value) ?? String(value));
// Hosted tools arrive as mcp__<server>__<tool>; evidence keeps the bare
// name, so a replayed call is plain text history, not an MCP result.
const toolName = (name) =>
    String(name || "tool")
        .split(/:|__/)
        .at(-1);

// Accepts chat tool calls ({id, function:{name, arguments}}) and Responses
// items ({call_id, name, arguments}).
const normalize = (call) => ({
    id: String(call.id ?? call.call_id ?? ""),
    name: toolName(call.function?.name ?? call.name),
    arguments: call.function?.arguments ?? call.arguments,
});

const parseObject = (text) => {
    try {
        const value = JSON.parse(text);
        return value && typeof value === "object" && !Array.isArray(value)
            ? value
            : null;
    } catch {
        return null;
    }
};

/** Replayed arguments must stay a JSON object, even when clipped. */
function argumentsOf(value) {
    const text = serialize(value || "{}");
    if (text.length <= MAX_ARGS_CHARS && parseObject(text)) return text;
    return JSON.stringify({ clipped_arguments: clip(text, MAX_ARGS_CHARS) });
}

/** Failed lookups are not evidence; `_side` channels are not text evidence. */
function resultOf(result) {
    const object = typeof result === "string" ? parseObject(result) : result;
    if (object && typeof object === "object" && !Array.isArray(object)) {
        if (object.error) return null;
        return Object.fromEntries(
            Object.entries(object).filter(([key]) => !key.startsWith("_")),
        );
    }
    return result;
}

export function createEvidenceStore({
    maxThreads = MAX_THREADS,
    maxEntries = MAX_ENTRIES,
    now = Date.now,
} = {}) {
    // Map keeps insertion order: first key is the least recently updated.
    const buckets = new Map();
    const keyOf = (threadId, userId) => `${threadId}:${userId}`;

    return {
        record(threadId, userId, toolCalls, toolResults) {
            const entries = [];
            toolCalls.forEach((rawCall, index) => {
                const result = resultOf(toolResults[index]);
                if (result === null || toolResults[index] === undefined) return;
                const call = normalize(rawCall);
                entries.push({
                    id: call.id,
                    at: now(),
                    tool: call.name,
                    args: argumentsOf(call.arguments),
                    result: clip(serialize(result), MAX_RESULT_CHARS),
                });
            });
            if (!entries.length) return;
            const key = keyOf(threadId, userId);
            const bucket = [...(buckets.get(key) ?? []), ...entries].slice(
                -maxEntries,
            );
            buckets.delete(key);
            buckets.set(key, bucket);
            while (buckets.size > maxThreads)
                buckets.delete(buckets.keys().next().value);
        },

        /**
         * Earlier lookups as Responses input items: an assistant note, then a
         * `function_call` + `function_call_output` pair per entry with unique
         * call ids. Empty when nothing is recorded for this requester.
         */
        replay(threadId, userId) {
            const bucket = buckets.get(keyOf(threadId, userId));
            if (!bucket?.length) return [];
            const seen = new Set();
            const items = [
                {
                    role: "assistant",
                    content: "My earlier lookups in this thread for this user:",
                },
            ];
            bucket.forEach((entry, index) => {
                // Providers repeat ids ("call_0", "1") across turns.
                const callId =
                    entry.id && !seen.has(entry.id)
                        ? entry.id
                        : `evidence_${index}`;
                seen.add(callId);
                const stamp = new Date(entry.at).toISOString().slice(11, 16);
                items.push(
                    {
                        type: "function_call",
                        call_id: callId,
                        name: entry.tool,
                        arguments: entry.args,
                    },
                    {
                        type: "function_call_output",
                        call_id: callId,
                        output: `[recorded ${stamp} UTC, may be clipped or stale] ${entry.result}`,
                    },
                );
            });
            return items;
        },

        clear(threadId) {
            for (const key of [...buckets.keys()])
                if (key.startsWith(`${threadId}:`)) buckets.delete(key);
        },
    };
}

// ---- loop guards -----------------------------------------------------------

const sortedJson = (value) =>
    JSON.stringify(value, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(
                  Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
              )
            : v,
    );

/** Name plus arguments, key order ignored; unparseable arguments compare as sent. */
export function callSignature(rawCall) {
    const call = normalize(rawCall);
    const raw = call.arguments ?? "";
    try {
        return `${call.name}:${sortedJson(JSON.parse(raw || "{}"))}`;
    } catch {
        return `${call.name}:${raw}`;
    }
}

/** The arguments recently passed to these tools, as a bulleted list. */
export function recentQueries(allCalls, names, limit = 8) {
    const wanted = new Set(names);
    const seen = [];
    for (const rawCall of [...allCalls].reverse()) {
        const call = normalize(rawCall);
        if (!wanted.has(call.name)) continue;
        let args;
        try {
            args = JSON.parse(call.arguments || "{}") || {};
        } catch {
            continue;
        }
        const summary = Object.entries(args)
            .filter(
                ([k, v]) =>
                    k !== "_context" &&
                    ["string", "number", "boolean"].includes(typeof v) &&
                    String(v).trim(),
            )
            .map(([k, v]) => `${k}=${String(v).slice(0, 60)}`)
            .join(", ");
        const line = `  - ${call.name}(${summary})`;
        if (!seen.includes(line)) seen.push(line);
        if (seen.length >= limit) break;
    }
    return seen.length
        ? seen.reverse().join("\n")
        : "  (no recorded arguments)";
}

export const BLOCKED_REPEAT_ERROR =
    "You already made this exact call in this conversation and it failed with the error above. Calling it again with the same arguments will fail again. Either change the arguments, or answer using what you already have.";

/**
 * One per turn. Per round: `nudge(calls)` BEFORE executing returns a system
 * guidance string (or null) when the same tool set repeats 3/6/10+ times in a
 * row; `blocked(call)` returns BLOCKED_REPEAT_ERROR for a verbatim retry of a
 * call that already failed (use it as that call's result without dispatching);
 * `finish(calls, results)` AFTER executing records failures and the call log.
 */
export function loopGuard() {
    let consecutive = 0;
    let last = null;
    const all = [];
    const failed = new Set();
    return {
        nudge(calls) {
            const names = calls.map((c) => normalize(c).name);
            const signature = JSON.stringify([...names].sort());
            consecutive = signature === last ? consecutive + 1 : 0;
            last = signature;
            const count = consecutive + 1;
            if (count < 3) return null;
            const tools = names.join(", ");
            const queries = recentQueries(all, names);
            if (count >= 10)
                return `[STOP AND RE-PLAN — you have called ${tools} ${count} times in a row.\nWhat you have already tried:\n${queries}\nRepeating this is not working. Something about the approach is wrong, not just the query. Think about which of these is true, then act on it:\n  1. The information exists but you are looking in the wrong place — switch tool (code_search grep vs search_code vs the code graph vs web search vs github_*), or search for a different term entirely: a filename, an error string, a symbol.\n  2. The information is not available to you — say so plainly and answer with what you do know, naming the gap.\n  3. You already have the answer and are over-verifying — write the answer now.\nYou decide which. Do not repeat a search you have already run.]`;
            if (count >= 6)
                return `[You have called ${tools} ${count} times consecutively without resolving the question.\nAlready tried:\n${queries}\nChange something material: a different tool, a different search term, or a broader/narrower scope. If further lookups are unlikely to help, answer with what you have and state what you could not determine.]`;
            return `[${tools} called ${count} times in a row. Check whether you already have enough to answer; if not, vary the tool or the query rather than repeating a similar search.]`;
        },
        blocked: (call) =>
            failed.has(callSignature(call)) ? BLOCKED_REPEAT_ERROR : null,
        finish(calls, results) {
            all.push(...calls);
            calls.forEach((call, index) => {
                const result = resultOf(results[index]);
                if (result === null) failed.add(callSignature(call));
            });
        },
    };
}
