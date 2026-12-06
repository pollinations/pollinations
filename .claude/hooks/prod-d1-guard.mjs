// PreToolUse hook for Claude Code and Codex: refuses agent queries against
// production D1. One slow statement there stalls every Gen and Enter request
// that needs D1 (AGENTS.md, "Production D1 Query Safety").
let input = "";
for await (const chunk of process.stdin) input += chunk;
const call = JSON.stringify(JSON.parse(input).tool_input ?? {});

const PROD = /production|fc771b05-4e24-48bf-980c-d09f21279bd1/;
const wrangler =
    /\bd1\s+(execute|export|migrations\s+apply)\b/.test(call) &&
    call.includes("--remote") &&
    PROD.test(call);
// The D1 REST API, e.g. /accounts/<id>/d1/database/<id>/query.
const rest = /fc771b05-4e24-48bf-980c-d09f21279bd1\/(query|raw|export)/.test(
    call,
);

if (wrangler || rest) {
    console.error(
        "Blocked: agents do not query production D1. Use the Tinybird d1_* snapshots or staging D1, or ask a maintainer to run one indexed single-record lookup.",
    );
    process.exit(2);
}
