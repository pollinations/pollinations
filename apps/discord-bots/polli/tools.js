// Tools the bot runs itself, on behalf of the person who asked.
//
// Gen's hosted agent never learns who is asking, so anything that depends on
// the asker (their Discord roles, the channels they can see, their account)
// runs here, as a function tool the agent calls through /v1/responses. The
// identity is closed over in code from the gateway event, never read from
// the model's arguments, and every handler re-checks the role (the old Polli
// filtered the schema per role and refused unoffered actions again at
// dispatch).

export const ROLES = { member: 0, collaborator: 1, admin: 2 };

// The old Polli's Discord role ids.
export const ADMIN_ROLE_IDS = ["911279121307414558", "1340339234065744006"];
export const COLLABORATOR_ROLE_IDS = ["1492562906665980105"];

/** The highest role a guild member holds. */
export function roleOf(member) {
    const has = (ids) => ids.some((id) => member?.roles?.cache?.has(id));
    if (has(ADMIN_ROLE_IDS)) return ROLES.admin;
    if (has(COLLABORATOR_ROLE_IDS)) return ROLES.collaborator;
    return ROLES.member;
}

// A batch of messages from several people is answered read-only: nobody's
// role may be used on behalf of someone else's message.
export const sharedRole = (roles) =>
    roles.length > 1 ? ROLES.member : (roles[0] ?? ROLES.member);

/**
 * @typedef {{
 *   name: string,
 *   description: string,
 *   parameters: object,
 *   minRole?: number,
 *   actions?: Record<string, number>,
 *   defaultAction?: string,
 *   run: (args: any, ctx: any) => Promise<unknown>,
 * }} Tool
 * `actions` maps each value of the `action` argument to the role it needs;
 * a tool with `actions` is offered with only the actions the role may use.
 */

// A tool with `actions` allows only the exact actions it lists: an unlisted
// spelling ("CLOSE", "__proto__") must not fall back to the member default.
const allowed = (tool, action, role) =>
    tool.actions
        ? Object.hasOwn(tool.actions, action) && role >= tool.actions[action]
        : role >= (tool.minRole ?? ROLES.member);

// A turn shared with someone else (a mixed batch, or Assist on another
// person's message) runs in public scope and may only read: every action
// above member is a write, and so are these, which act as the asker.
const SHARED_BLOCKED = new Set([
    "github_custom",
    "subscribe_issue",
    "unsubscribe_issue",
    "unsubscribe_all",
    "list_subscriptions",
    "github_issue:create",
    "github_issue:comment",
    "github_issue:edit_comment",
    "github_issue:delete_comment",
    "github_issue:edit",
    "github_pr:review",
    "github_pr:comment",
]);
export const SHARED_READ_ONLY_ERROR =
    "Mixed-user batch is read-only. Defer this message to process its writes separately.";
const readOnly = (tool, action) =>
    !SHARED_BLOCKED.has(tool.name) &&
    !SHARED_BLOCKED.has(`${tool.name}:${action}`) &&
    (!tool.actions || tool.actions[action] === ROLES.member);

const permitted = (tool, action, role, scope) =>
    allowed(tool, action, role) &&
    (scope !== "public" || readOnly(tool, action));

/** The tools a role (and scope) is offered, as Responses function tools. */
export function offered(tools, role, scope) {
    return tools.flatMap((tool) => {
        const actions = tool.actions
            ? Object.fromEntries(
                  Object.keys(tool.actions).map((action) => [
                      action,
                      permitted(tool, action, role, scope),
                  ]),
              )
            : {};
        const usable = tool.actions
            ? Object.values(actions).some(Boolean)
            : permitted(tool, undefined, role, scope);
        if (!usable) return [];
        const parameters = structuredClone(tool.parameters);
        if (tool.actions)
            parameters.properties.action.enum = Object.keys(actions).filter(
                (action) => actions[action],
            );
        return [
            {
                type: "function",
                name: tool.name,
                description: forRole(tool.description, role, actions),
                parameters,
            },
        ];
    });
}

// "- close/reopen: ..." names the actions a description line is about.
const ACTION_LINE = /^\s*-\s*([a-z_]+(?:\s*\/\s*[a-z_]+)*)\b/;

// A description line naming actions is shown only when every one of them is
// offered (`actions`: action -> offered), as the old Polli's per-role schema
// filter did; other lines tagged [admin...] or [collaborator...] only to
// roles that hold that tag.
export function forRole(description, role, actions = {}) {
    return description
        .split("\n")
        .filter((line) => {
            const names =
                ACTION_LINE.exec(line)?.[1]
                    .split("/")
                    .map((name) => name.trim()) ?? [];
            if (
                names.length &&
                names.every((name) => Object.hasOwn(actions, name))
            )
                return names.every((name) => actions[name]);
            return (
                !(line.includes("[admin") && role < ROLES.admin) &&
                !(line.includes("[collaborator") && role < ROLES.collaborator)
            );
        })
        .join("\n");
}

/** Remembers read-only results for `ttl` ms, as the old Polli did (60 s). */
export function readCache(ttl = 60_000, now = Date.now) {
    const entries = new Map();
    return {
        get: (key) => {
            const entry = entries.get(key);
            return entry && entry.until > now() ? entry.text : undefined;
        },
        set(key, text) {
            for (const [k, entry] of entries)
                if (entry.until <= now()) entries.delete(k);
            entries.set(key, { text, until: now() + ttl });
        },
        clear: () => entries.clear(),
    };
}

/**
 * Runs one call the agent made. Failures go back to the agent as text.
 * `cache` (readCache) answers a repeated read by the same person in the same
 * channel and scope; any write empties it.
 */
export async function execute(tools, call, ctx, cache) {
    const tool = tools.find((candidate) => candidate.name === call.name);
    try {
        if (!tool) throw new Error(`Unknown tool ${call.name}`);
        const args = JSON.parse(call.arguments || "{}");
        if (tool.actions && args.action === undefined && tool.defaultAction)
            args.action = tool.defaultAction;
        // Otherwise name the actions this user may use.
        if (tool.actions && args.action === undefined)
            throw new Error(
                `action is required: one of ${Object.keys(tool.actions)
                    .filter((a) => permitted(tool, a, ctx.role, ctx.scope))
                    .join(", ")}`,
            );
        if (!allowed(tool, args.action, ctx.role))
            throw new Error(
                `${args.action ?? call.name} is not available to this user`,
            );
        const read = readOnly(tool, args.action);
        if (ctx.scope === "public" && !read)
            throw new Error(SHARED_READ_ONLY_ERROR);
        const key =
            read &&
            cache &&
            CACHED_ACTIONS.has(args.action) &&
            JSON.stringify([
                ctx.userId,
                ctx.scope,
                ctx.channelId,
                call.name,
                call.arguments,
            ]);
        const hit = key && cache.get(key);
        if (hit) return hit;
        const result = await tool.run(args, ctx);
        const full =
            typeof result === "string" ? result : JSON.stringify(result);
        // One huge result would make the whole run fail; cut it and say so.
        const text =
            full.length > MAX_RESULT_CHARS
                ? `${full.slice(0, MAX_RESULT_CHARS)}
[truncated: result exceeded ${MAX_RESULT_CHARS} characters]`
                : full;
        if (!read) cache?.clear();
        else if (key && !text.startsWith('{"error"')) cache.set(key, text);
        return text;
    } catch (error) {
        return JSON.stringify({ error: error.message });
    }
}

const MAX_RESULT_CHARS = 60_000;

// The reads the old Polli cached: lookups whose answer holds for a minute.
// Live state (checks, diffs, history, grep, file reads) is always fetched.
const CACHED_ACTIONS = new Set([
    "get",
    "search",
    "list",
    "view",
    "find_similar",
    "list_labels",
    "list_milestones",
    "get_sub_issues",
    "get_parent",
]);

// Chat messages (text, or text plus image_url parts) as Responses input.
export function toInput(messages) {
    return messages.map((message) => ({
        role: message.role,
        content:
            typeof message.content === "string"
                ? message.content
                : message.content.map((part) =>
                      part.type === "image_url"
                          ? {
                                type: "input_image",
                                image_url: part.image_url.url,
                            }
                          : { type: "input_text", text: part.text },
                  ),
    }));
}

export const answerText = (output) =>
    output
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content)
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join("");

// Where an output's working part ends: just after its last tool call or
// result. Text before that was written while choosing tools and is private.
const workEnd = (output) =>
    output.findLastIndex(
        (item) =>
            item.type === "function_call" ||
            item.type === "function_call_output",
    ) + 1;

/** The answer in an output: only the text after its last tool call. */
export const finalText = (output) => answerText(output.slice(workEnd(output)));

// Gen runs the agent's own MCP tools (code and web search, scraping,
// visuals) itself: each comes back as a `function_call` named
// mcp__<server>__<tool> followed by its `function_call_output`, whose output
// is the MCP result as JSON text. Returns that result as text (an error as
// {error}) and the images it links.
function hostedResult(item) {
    const raw =
        typeof item?.output === "string"
            ? item.output
            : (item?.output ?? []).map((part) => part.text ?? "").join("");
    let result;
    try {
        result = JSON.parse(raw);
    } catch {
        return { text: raw, images: [] };
    }
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
    if (result.isError)
        return { text: JSON.stringify({ error: text }), images: [] };
    return {
        text,
        images: parts
            .filter(
                (part) =>
                    part.type === "resource_link" &&
                    /^image\//.test(part.mimeType ?? "") &&
                    /^https:\/\//.test(part.uri),
            )
            .map((part) => part.uri),
    };
}

// The old Polli's max_iterations: the loop guard, not this cap, is what
// stops a runaway turn.
export const MAX_ROUNDS = 500;

export const ROUND_CAP_NOTE =
    "Tool limit reached for this turn. Answer now with what you already have, and say what you could not verify.";

/**
 * Asks until the agent answers without calling a bot tool. `ask(input,
 * tools)` returns a Responses `output` array. Each round's whole output
 * (interim text, the agent's hosted calls and results, and the calls for this
 * bot) is replayed in `input` with this bot's results, which is how a
 * stateless Responses run continues. `current` (chat messages, the request
 * being answered) goes last, after the replayed evidence.
 *
 * Optional hooks, all from the old Polli's turn loop:
 *  - replay: Responses items (earlier tool evidence) placed before `current`
 *  - guard: { nudge(calls), blocked(call), finish(calls, outputs) }. Hosted
 *    calls already ran inside gen, so the guard sees them one by one after
 *    the fact: a loop or a repeat of a failed call among them is pointed out
 *    in the next round's input.
 *  - onRound(items): the round's working items (everything written while
 *    choosing tools, never the answer), before this bot runs its tools
 *  - ingest({ hadCalls }): chat messages that arrived mid-turn, or []; read
 *    before every ask and again when the agent is about to answer. It may
 *    change ctx.role (a second author joined), so tools are offered per round.
 *  - cache: readCache() for repeated reads
 * After `maxRounds` the agent is asked once more without bot tools.
 * Returns the answer (only the text after the last tool call; "" when there
 * is none), every call made (hosted ones included) and its result, for
 * evidence, and the images hosted tools rendered.
 */
export async function converse({
    ask,
    messages,
    current = [],
    tools,
    ctx,
    maxRounds = MAX_ROUNDS,
    replay = [],
    guard,
    onRound,
    ingest,
    cache,
}) {
    const input = [...toInput(messages), ...replay, ...toInput(current)];
    const calls = [];
    const outputs = [];
    const images = [];
    const done = (text) => ({ text, calls, outputs, input, images });
    const note = (nudge, notes) => {
        for (const content of [nudge, ...notes].filter(Boolean))
            input.push({ role: "system", content });
    };
    const take = async () => {
        const extra = (await ingest?.({ hadCalls: calls.length > 0 })) ?? [];
        input.push(...toInput(extra));
        return extra.length > 0;
    };
    for (let round = 0; round < maxRounds; round++) {
        await take();
        const output = await ask(input, offered(tools, ctx.role, ctx.scope));
        const results = new Map(
            output
                .filter((item) => item.type === "function_call_output")
                .map((item) => [item.call_id, item]),
        );
        const hosted = output.filter(
            (item) =>
                item.type === "function_call" && results.has(item.call_id),
        );
        const made = output.filter(
            (item) =>
                item.type === "function_call" && !results.has(item.call_id),
        );
        const hostedResults = hosted.map((call) =>
            hostedResult(results.get(call.call_id)),
        );
        for (const result of hostedResults) images.push(...result.images);
        const hostedTexts = hostedResults.map((result) => result.text);
        // Hosted calls, in the order gen ran them: each step counts toward a
        // loop, and a verbatim repeat of a failed call is noted.
        const notes = [];
        let nudge = null;
        hosted.forEach((call, index) => {
            const blocked = guard?.blocked(call);
            if (blocked) notes.push(`[${call.name}] ${blocked}`);
            nudge = guard?.nudge([call]) ?? nudge;
            guard?.finish([call], [hostedTexts[index]]);
        });
        calls.push(...hosted);
        outputs.push(...hostedTexts);
        if (!made.length) {
            if (hosted.length)
                await onRound?.(output.slice(0, workEnd(output)));
            input.push(...output);
            // A message that arrived meanwhile starts another round.
            if (await take()) {
                note(nudge, notes);
                continue;
            }
            return done(finalText(output));
        }
        await onRound?.(output);
        note(guard?.nudge(made) ?? nudge, notes);
        input.push(...output);
        // Independent calls run together, as the old Polli's gather did.
        const madeResults = await Promise.all(
            made.map((call) => {
                const blocked = guard?.blocked(call);
                return blocked
                    ? JSON.stringify({ error: blocked })
                    : execute(tools, call, ctx, cache);
            }),
        );
        input.push(
            ...made.map((call, index) => ({
                type: "function_call_output",
                call_id: call.call_id,
                output: madeResults[index],
            })),
        );
        guard?.finish(made, madeResults);
        calls.push(...made);
        outputs.push(...madeResults);
    }
    // Out of rounds: one last answer from what the turn found, as the old
    // Polli did, instead of throwing the whole turn away. An empty one goes
    // to the caller's empty-answer retry.
    input.push({ role: "system", content: ROUND_CAP_NOTE });
    return done(finalText(await ask(input, [])));
}
