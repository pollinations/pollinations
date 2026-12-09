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

/** The tools a role is offered, as Responses function tools. */
export function offered(tools, role) {
    return tools
        .filter((tool) =>
            tool.actions
                ? Object.values(tool.actions).some((min) => role >= min)
                : role >= (tool.minRole ?? ROLES.member),
        )
        .map((tool) => {
            const parameters = structuredClone(tool.parameters);
            if (tool.actions)
                parameters.properties.action.enum = Object.keys(
                    tool.actions,
                ).filter((action) => allowed(tool, action, role));
            return {
                type: "function",
                name: tool.name,
                description: forRole(tool.description, role),
                parameters,
            };
        });
}

// Description lines tagged [admin] or [collaborator] are shown only to roles
// that may use them, as the old Polli's per-role schema filter did.
export function forRole(description, role) {
    return description
        .split("\n")
        .filter(
            (line) =>
                !(line.includes("[admin]") && role < ROLES.admin) &&
                !(line.includes("[collaborator]") && role < ROLES.collaborator),
        )
        .join("\n");
}

/** Runs one call the agent made. Failures go back to the agent as text. */
export async function execute(tools, call, ctx) {
    const tool = tools.find((candidate) => candidate.name === call.name);
    try {
        if (!tool) throw new Error(`Unknown tool ${call.name}`);
        const args = JSON.parse(call.arguments || "{}");
        if (!allowed(tool, args.action, ctx.role))
            throw new Error(
                `${args.action ?? call.name} is not available to this user`,
            );
        const result = await tool.run(args, ctx);
        const text = typeof result === "string" ? result : JSON.stringify(result);
        // One huge result would make the whole run fail; cut it and say so.
        return text.length > MAX_RESULT_CHARS
            ? `${text.slice(0, MAX_RESULT_CHARS)}
[truncated: result exceeded ${MAX_RESULT_CHARS} characters]`
            : text;
    } catch (error) {
        return JSON.stringify({ error: error.message });
    }
}

const MAX_RESULT_CHARS = 60_000;

// Chat messages (text, or text plus image_url parts) as Responses input.
export function toInput(messages) {
    return messages.map((message) => ({
        role: message.role,
        content:
            typeof message.content === "string"
                ? message.content
                : message.content.map((part) =>
                      part.type === "image_url"
                          ? { type: "input_image", image_url: part.image_url.url }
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

/**
 * Asks until the agent answers without calling a tool. `ask(input, tools)`
 * returns a Responses `output` array. Each round's calls and results are
 * replayed in `input`, which is how a stateless Responses run continues.
 *
 * Optional hooks, all from the old Polli's turn loop:
 *  - replay: Responses items (earlier tool evidence) placed before the turn
 *  - guard: { nudge(calls), blocked(call), finish(calls, outputs) }
 *  - onRound(output): runs after a round that asked for tools, before they run
 *  - ingest({ hadCalls }): chat messages that arrived mid-turn, or []; read
 *    before every ask and again when the agent is about to answer. It may
 *    change ctx.role (a second author joined), so tools are offered per round.
 * Returns the answer plus every call made and its result, for evidence.
 */
export async function converse({
    ask,
    messages,
    tools,
    ctx,
    maxRounds = 20,
    replay = [],
    guard,
    onRound,
    ingest,
}) {
    const input = [...toInput(messages), ...replay];
    const calls = [];
    const outputs = [];
    const take = async () => {
        const extra = (await ingest?.({ hadCalls: calls.length > 0 })) ?? [];
        input.push(...toInput(extra));
        return extra.length > 0;
    };
    for (let round = 0; round < maxRounds; round++) {
        await take();
        const output = await ask(input, offered(tools, ctx.role));
        const made = output.filter((item) => item.type === "function_call");
        if (!made.length) {
            if (await take()) continue;
            return { text: answerText(output), calls, outputs, input };
        }
        await onRound?.(output);
        const nudge = guard?.nudge(made);
        if (nudge) input.push({ role: "system", content: nudge });
        const results = [];
        for (const call of made) {
            input.push({
                type: "function_call",
                call_id: call.call_id,
                name: call.name,
                arguments: call.arguments,
            });
            const blocked = guard?.blocked(call);
            const result = blocked
                ? JSON.stringify({ error: blocked })
                : await execute(tools, call, ctx);
            results.push(result);
            input.push({
                type: "function_call_output",
                call_id: call.call_id,
                output: result,
            });
        }
        guard?.finish(made, results);
        calls.push(...made);
        outputs.push(...results);
    }
    throw new Error(`No answer after ${maxRounds} tool rounds`);
}
