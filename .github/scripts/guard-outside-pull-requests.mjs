// Alerts the private operators' channel when a pull request from outside the
// team touches what CI runs with rights. The pull request is only read as data
// through the API. Run logs are public, so they never say what matched.

import { readFile } from "node:fs/promises";
import { github, TEAM_IDS } from "./park-extra-items.mjs";

// The compare API returns at most this many files.
const MAX_FILES = 300;

// Workflows with secrets or write access run these files, or read them as
// configuration. app.json is only data, and app submissions change it.
const PRIVILEGED = [
    /^\.github\//,
    /^apps\/agents\/weaver\/(?!README\.md$)/,
    /^apps\/mcp\/repo\/sync-index\.js$/,
    /^(enter|gen)\.pollinations\.ai\/scripts\//,
    /^operations\/app-management\/(?!app\.json$)/,
    /^operations\/dashboards\/kpi\/scripts\//,
    /^operations\/data-sync\//,
    /^operations\/infrastructure\/(azure-sandboxes|deployment|gpu\/zonos|mcp-registry)\//,
    /^operations\/monitoring\/(community-leaderboards|infra-watch|model-evals)\//,
    /^operations\/news\/scripts\//,
    /(^|\/)(\.sops\.yaml|\.npmrc|\.gitattributes|\.gitmodules|binding\.gyp)$/,
];
const TOKENS =
    /id-token|ACTIONS_ID_TOKEN_REQUEST|ACTIONS_RUNTIME_TOKEN|secrets["']?\s*:\s*["']?inherit|pull_request_target/i;
// npm runs these by itself on install, pack or publish.
const INSTALL_SCRIPT =
    /"(pre|post)?(install|prepare|pack)"|"prepublish(Only)?"/;
// The package commands that production deploys and npm releases run.
const RELEASE_PACKAGE =
    /^((enter|gen)\.)?pollinations\.ai\/package\.json$|^packages\/[^/]+\/package\.json$/;
const RELEASE_COMMAND =
    /"(pre|post)?(build|deploy|docs|migrate|publish|push-secrets)(:[\w:-]+)?"\s*(:|$)/;
const BUILD_FILE =
    /(^|\/)(package\.json|Dockerfile[^/]*|Makefile|wrangler\.\w+|[^/]+\.config\.[cm]?[jt]s|[^/]+\.sh)$|(^|\/)scripts\//;
// A web address other than our own or this machine, or a transfer command
// that doesn't plainly name one of ours.
const OUTSIDE_HOST =
    /(https?|wss?):\/\/(?!(([\w-]+\.)*(pollinations|myceli)\.ai|localhost|127\.0\.0\.1)(:\d+)?([/\s"'`)]|$))|\bnc(at)?\s|\b(curl|wget)\s(?!(?=.*https?:\/\/)[^$`#]*$)/i;
const MEDIA =
    /\.(png|jpe?g|gif|webp|avif|ico|mp[34]|wav|webm|woff2?|ttf|pdf)$/i;
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

// JSON and YAML accept \u0069 for "i", so read lines as a parser would.
const decode = (line) =>
    line.replace(/\\u([0-9a-f]{4})/gi, (_, hex) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
    );

// files: the compare API's list. Each finding has the file, the reason and
// the changed lines behind it, so a later check can tell whether they changed.
// A list that was cut off can't be compared, so it counts as new per commit.
export function findings(files, sha) {
    const found = [];
    for (const file of files) {
        const { filename: path, patch } = file;
        const add = (reason, content) => found.push({ path, reason, content });
        const changed = (patch ?? "")
            .split("\n")
            .filter((line) => /^[+-]/.test(line));
        const added = changed
            .filter((line) => line.startsWith("+"))
            .map((line) => decode(line.slice(1)));
        const matching = (rule) => added.filter((line) => rule.test(line));

        if (
            [path, file.previous_filename ?? ""].some((name) =>
                PRIVILEGED.some((rule) => rule.test(name)),
            )
        )
            add("runs with rights in CI", [file.status, ...changed]);
        const tokens = matching(TOKENS);
        if (tokens.length) add("asks for tokens or secrets", tokens);
        if (path.endsWith("package.json")) {
            const scripts = matching(INSTALL_SCRIPT);
            // All changed lines: a command can be on the line after its name.
            if (scripts.length) add("adds an install script", changed);
        }
        if (RELEASE_PACKAGE.test(path)) {
            const commands = matching(RELEASE_COMMAND);
            if (commands.length) add("changes a release command", changed);
        }
        // People run the GPU setup scripts on rented servers; CI doesn't.
        if (
            BUILD_FILE.test(path) &&
            !path.startsWith("operations/infrastructure/gpu/")
        ) {
            const hosts = matching(OUTSIDE_HOST);
            if (hosts.length) add("contacts an outside host", hosts);
        }
        // GitHub leaves the patch out when it is too large or binary.
        const lines =
            added.length === (file.additions ?? 0) &&
            changed.length === (file.changes ?? 0);
        const nothingToRead =
            file.status === "removed" ||
            (file.status === "renamed" && file.changes === 0) ||
            file.sha === EMPTY_BLOB ||
            (MEDIA.test(path) && !file.changes);
        if (!nothingToRead && (patch === undefined || !lines))
            add("change too large to read", [file.sha]);
    }
    if (files.length >= MAX_FILES)
        found.push({
            path: `${MAX_FILES} or more files`,
            reason: "change too large to read",
            content: [sha],
        });
    return found;
}

// Paths come from the pull request: no line breaks, backticks or long names.
const plain = (path) => path.replace(/[^\w./@+ -]/g, "?").slice(0, 100);

export function message(repo, pull, found) {
    const shown = found
        .slice(0, 5)
        .map(({ path, reason }) => `- \`${plain(path)}\`: ${reason}`);
    if (found.length > shown.length)
        shown.push(`- and ${found.length - shown.length} more`);
    return [
        `**Check this outside pull request:** <https://github.com/${repo}/pull/${pull.number}> by \`${plain(pull.user.login)}\``,
        ...shown,
        "Don't approve its checks before reading the workflow changes.",
    ].join("\n");
}

async function send(webhook, content) {
    // Without wait, Discord also answers 204 when it couldn't save the message.
    const url = new URL(webhook);
    url.searchParams.set("wait", "true");
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Discord: ${response.status}`);
}

export async function run(env) {
    const {
        GITHUB_TOKEN: token,
        GITHUB_REPOSITORY: repo,
        DISCORD_WEBHOOK_URL: webhook,
    } = env;
    if (!webhook) throw new Error("DISCORD_WEBHOOK_URL is missing");
    const { pull_request: pull } = JSON.parse(
        await readFile(env.GITHUB_EVENT_PATH, "utf8"),
    );
    const { user, head, base } = pull;
    // Only people with write access can push a branch to this repository.
    const ownBot = user.type === "Bot" && head.repo?.full_name === repo;
    if (TEAM_IDS.has(user.id) || ownBot) return;

    const check = async (sha) => {
        const { files } = await github(
            token,
            "GET",
            `/repos/${repo}/compare/${base.sha}...${sha}`,
        );
        return findings(files, sha);
    };
    let found;
    try {
        found = await check(head.sha);
        if (!found.length) return;
        // The last commit of this pull request whose check went through.
        const { workflow_runs: runs } = await github(
            token,
            "GET",
            `/repos/${repo}/actions/workflows/guard-outside-pull-requests.yml/runs?event=pull_request_target&status=success&per_page=100&branch=${encodeURIComponent(head.ref)}`,
        );
        const last = runs.find(
            (r) =>
                r.display_title === `PR ${pull.number}` &&
                String(r.id) !== env.GITHUB_RUN_ID,
        );
        // A force push can make that commit unreadable; then alert again.
        const before = last
            ? await check(last.head_sha).catch((error) => {
                  if (/: 404$/.test(error.message)) return [];
                  throw error;
              })
            : [];
        const known = new Set(before.map((f) => JSON.stringify(f)));
        if (found.every((f) => known.has(JSON.stringify(f)))) return;
    } catch (error) {
        await send(
            webhook,
            `Couldn't check <https://github.com/${repo}/pull/${pull.number}> for risky changes. Read its workflow changes before approving its checks.`,
        );
        throw error;
    }
    await send(webhook, message(repo, pull, found));
}

if (import.meta.url === `file://${process.argv[1]}`) await run(process.env);
