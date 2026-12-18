import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("./prod-d1-guard.mjs", import.meta.url));

// Only the hook runs. The commands below are input data, never shell commands.
for (const [status, commands] of [
    [
        2,
        [
            "wrangler d1 execute DB --remote",
            [
                "npx",
                "wrangler",
                "d1",
                "export",
                "DB",
                "--remote",
                "-e",
                "production",
            ],
            "wrangler d1 migrations list DB --remote -e production",
            "wrangler d1 migrations apply DB --remote --env production",
            "npm run migrate:production",
            "wrangler d1 execute DB --remote -e staging && wrangler d1 execute DB --remote",
            "cf d1 query production-pollinations-enter-db",
            "curl https://api.cloudflare.com/client/v4/accounts/a/d1/database/b/query",
            "npm run dev:production",
            "CLOUDFLARE_ENV=production vite dev",
            "npx wrangler dev --env production",
            "npx wrangler@4.151.0 dev --remote",
            "curl https://enter.pollinations.ai/api/admin/trigger-d1-sync",
            "gh workflow run data-sync-d1-tinybird.yml",
            "gh workflow run billing-check-fraud.yml",
            "gh workflow run data-sync-github-usernames.yml",
            "node --enable-source-maps enter.pollinations.ai/scripts/check-fraud-bans.mjs",
            "node enter.pollinations.ai/scripts/sync-github-usernames.mjs --dry-run",
            "node enter.pollinations.ai/scripts/check-fraud-bans.mjs",
            "bash operations/data-sync/d1-to-tinybird.sh",
        ],
    ],
    [
        0,
        [
            "wrangler d1 execute DB --local",
            "wrangler d1 execute DB --remote --env staging --command 'SELECT 1;'",
            "wrangler d1 migrations apply DB --remote -e development",
            "wrangler d1 insights DB --env production",
            "wrangler dev --local",
            "wrangler dev --remote -e staging",
            "gh workflow view data-sync-d1-tinybird.yml",
            "CLOUDFLARE_ENV=production vite build",
            "node --test enter.pollinations.ai/scripts/sync-github-usernames.test.mjs",
            "cat operations/data-sync/d1-to-tinybird.sh",
            'observability/scripts/tb-prod.sh "SELECT max(synced_at) FROM d1_user FORMAT JSON"',
        ],
    ],
]) {
    for (const command of commands) {
        test(`${status ? "block" : "allow"} ${command}`, () => {
            const result = spawnSync(process.execPath, [hook], {
                input: JSON.stringify({ tool_input: { command } }),
                encoding: "utf8",
            });
            assert.equal(result.status, status, result.stderr);
            if (status) assert.match(result.stderr, /Tinybird/);
        });
    }
}
