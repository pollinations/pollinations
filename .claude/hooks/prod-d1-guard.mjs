// PreToolUse hook for Claude Code and Codex: refuses agent queries against
// production D1. One slow statement there stalls every Gen and Enter request
// that needs D1 (AGENTS.md, "Production D1 Query Safety").
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { command } = JSON.parse(input).tool_input ?? {};
const call = Array.isArray(command) ? command.join(" ") : String(command ?? "");

// A remote query is production unless it targets the staging or development
// environment or database: some configs (infra-watch) bind production D1 as
// the default `DB`. Each chained command is judged on its own.
const NON_PROD =
    /\s(--env|-e)[=\s]+(staging|development)(\s|$)|\s(staging|development)-pollinations-enter-db(\s|$)/i;
const wrangler = call
    .replaceAll("\\\n", " ")
    // Split at shell separators outside quotes; SQL can contain them.
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"|(&&|\|\||[;|\n])/g, (m, sep) =>
        sep ? "\0" : m,
    )
    .split("\0")
    .some(
        (part) =>
            /\bd1\s+(execute|export|migrations\s+apply)\b/.test(part) &&
            part.includes("--remote") &&
            (!NON_PROD.test(part) ||
                /production|enter-prod|fc771b05-4e24-48bf-980c-d09f21279bd1/i.test(
                    part,
                )),
    );
const other =
    /migrate:production|check-fraud-bans|\/d1\/database\/\S+\/(query|raw|export)/i.test(
        call,
    );

if (wrangler || other) {
    console.error(
        "Blocked: agents do not query production D1. Use the Tinybird d1_* snapshots or staging D1, or ask a maintainer to run one indexed single-record lookup.",
    );
    process.exit(2);
}
