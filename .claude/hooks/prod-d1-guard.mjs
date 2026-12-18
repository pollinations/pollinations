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
const PRODUCTION =
    /production|enter-prod|fc771b05-4e24-48bf-980c-d09f21279bd1/i;
const blocked = call
    .replaceAll("\\\n", " ")
    // Split at shell separators outside quotes; SQL can contain them.
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"|(&&|\|\||[;|\n])/g, (m, sep) =>
        sep ? "\0" : m,
    )
    .split("\0")
    .some((part) => {
        // These entry points read production even in dry-run or review mode.
        if (
            /\b(migrate|dev):production\b|\/d1\/database\/\S+\/(query|raw|export)|\/api\/admin\/trigger-d1-sync/i.test(
                part,
            )
        )
            return true;
        if (
            /(^|\b(node|bun|bash|sh)\s+)\s*(-\S+\s+)*\S*(check-fraud-bans\.mjs|sync-github-usernames\.mjs|d1-to-tinybird\.sh)\b/.test(
                part,
            )
        )
            return true;
        if (
            /\bgh\s+workflow\s+run\s+.*\b(data-sync-d1-tinybird|data-sync-github-usernames|billing-check-fraud)\.yml\b/.test(
                part,
            )
        )
            return true;

        if (NON_PROD.test(part) && !PRODUCTION.test(part)) return false;
        if (/\bcf\s+d1\s+query\b/.test(part)) return true;
        if (/\bd1\s+(execute|export|migrations\s+(apply|list))\b/.test(part)) {
            return part.includes("--remote");
        }
        // The production configs opt into live D1 bindings even without --remote.
        const wranglerDev = /\bwrangler(@\S+)?\s+dev\b/.test(part);
        return (
            (wranglerDev && part.includes("--remote")) ||
            ((wranglerDev || /\bvite\s+dev\b/.test(part)) &&
                /(?:CLOUDFLARE_ENV=|(?:--env|-e)[=\s]+)['"]?production\b/.test(
                    part,
                ))
        );
    });

if (blocked) {
    console.error(
        "Blocked: agents do not query production D1. Use read-only Tinybird d1_* snapshots and report max(synced_at) in UTC. Escalate missing or stale evidence to a maintainer. Do not expand OAuth scopes.",
    );
    process.exit(2);
}
