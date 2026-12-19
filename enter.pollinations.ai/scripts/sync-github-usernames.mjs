#!/usr/bin/env node

/**
 * Synchronize mutable GitHub usernames from immutable GitHub account IDs.
 *
 * GitHub's GraphQL API accepts the legacy global ID derived from a numeric
 * account ID. Resolving 100 IDs through `nodes` costs one GraphQL point, so a
 * full scan of Enter's users remains well within the GitHub App rate limit.
 *
 * Required environment variables:
 * - GITHUB_TOKEN              GitHub App installation token
 * - TINYBIRD_READ_TOKEN      Read the existing d1_user snapshot
 * - Wrangler credentials for production D1 writes (unless --dry-run)
 *
 * Usage:
 *   node enter.pollinations.ai/scripts/sync-github-usernames.mjs
 *   node enter.pollinations.ai/scripts/sync-github-usernames.mjs --dry-run
 */

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const enterWorkdir = fileURLToPath(new URL("../", import.meta.url));

const GITHUB_BATCH_SIZE = 100;
const D1_WRITE_BATCH_SIZE = 50;
const GITHUB_CONCURRENCY = 20;
const MAX_RETRIES = 3;

const githubToken = process.env.GITHUB_TOKEN;
const dryRun = process.argv.includes("--dry-run");

export function legacyGithubNodeId(githubId) {
    if (!Number.isSafeInteger(githubId) || githubId <= 0) {
        throw new Error(`Invalid GitHub account ID: ${githubId}`);
    }
    return Buffer.from(`04:User${githubId}`).toString("base64");
}

export function chunk(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}

export function selectUsernameChanges(users, githubUsers) {
    const usernamesByGithubId = new Map(
        githubUsers
            .filter(
                (user) =>
                    Number.isSafeInteger(user.githubId) &&
                    typeof user.login === "string" &&
                    user.login.length > 0,
            )
            .map((user) => [user.githubId, user.login]),
    );

    const idsByUsername = Map.groupBy(
        users.filter((user) => user.githubUsername),
        (user) => user.githubUsername.toLowerCase(),
    );

    return users.flatMap((user) => {
        const githubUsername = usernamesByGithubId.get(user.githubId);
        if (!githubUsername || githubUsername === user.githubUsername) {
            return [];
        }
        return [
            {
                id: user.id,
                githubId: user.githubId,
                previousUsername: user.githubUsername,
                githubUsername,
                // Accounts the snapshot shows holding the new login.
                holderIds: (
                    idsByUsername.get(githubUsername.toLowerCase()) ?? []
                )
                    .map((holder) => holder.id)
                    .filter((id) => id !== user.id),
            },
        ];
    });
}

// This job writes to D1. Stop if a newer upload is incomplete or the
// latest complete snapshot is older than Infra Watch's six-hour limit.
export const snapshotSql = `SELECT id, github_id AS githubId, github_username AS githubUsername,
        toUnixTimestamp(synced_at) AS syncedAt, count(*) OVER () AS expected
    FROM current_d1_user
    WHERE github_id IS NOT NULL
        AND toUnixTimestamp(synced_at) >= toUnixTimestamp(now()) - 6 * 3600
        AND synced_at = (SELECT max(synced_at) FROM d1_user)`;

// The JSON row count describes the response, not the full set of eligible users.
export function snapshotUsers({ data, error }) {
    if (error || !Array.isArray(data) || !data.length)
        throw new Error("Missing, stale or incomplete Tinybird user snapshot");
    if (data.length !== Number(data[0].expected))
        throw new Error("Incomplete Tinybird user response");
    return data;
}

export async function loadUsers() {
    const token = process.env.TINYBIRD_READ_TOKEN;
    if (!token) throw new Error("TINYBIRD_READ_TOKEN is required");
    const response = await fetch(
        "https://api.europe-west2.gcp.tinybird.co/v0/sql",
        {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
            body: new URLSearchParams({ q: `${snapshotSql} FORMAT JSON` }),
            signal: AbortSignal.timeout(60000),
        },
    );
    if (!response.ok)
        throw new Error(`Tinybird returned HTTP ${response.status}`);
    const data = snapshotUsers(await response.json());
    console.log(
        `Loaded ${data.length} GitHub accounts from Tinybird snapshot dated ${new Date(data[0].syncedAt * 1000).toISOString()}`,
    );
    return data;
}

function retryDelayMs(response, attempt) {
    const retryAfterSeconds = Number(response.headers.get("retry-after"));
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        return retryAfterSeconds * 1_000;
    }
    return 250 * 2 ** (attempt - 1);
}

async function loadGithubUserBatch(users) {
    const ids = users.map((user) => legacyGithubNodeId(user.githubId));
    const query = `
        query GithubUsernames($ids: [ID!]!) {
            nodes(ids: $ids) {
                ... on User {
                    databaseId
                    login
                }
            }
            rateLimit {
                cost
                remaining
            }
        }
    `;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const response = await fetch("https://api.github.com/graphql", {
            method: "POST",
            headers: {
                Accept: "application/vnd.github+json",
                Authorization: `Bearer ${githubToken}`,
                "Content-Type": "application/json",
                "User-Agent": "pollinations-github-username-sync",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            body: JSON.stringify({ query, variables: { ids } }),
        });

        if (!response.ok) {
            if (
                (response.status === 429 || response.status >= 500) &&
                attempt < MAX_RETRIES
            ) {
                const delay = retryDelayMs(response, attempt);
                console.log(
                    `GitHub batch retry ${attempt}/${MAX_RETRIES - 1} after ${delay}ms (HTTP ${response.status})`,
                );
                await new Promise((resolve) => setTimeout(resolve, delay));
                continue;
            }
            throw new Error(
                `GitHub GraphQL failed (${response.status}): ${await response.text()}`,
            );
        }

        const body = await response.json();
        if (!body.data?.nodes || !Array.isArray(body.data.nodes)) {
            throw new Error(
                `GitHub GraphQL returned no nodes: ${JSON.stringify(body.errors ?? body)}`,
            );
        }

        return {
            users: body.data.nodes.flatMap((node) =>
                Number.isSafeInteger(node?.databaseId) &&
                typeof node.login === "string"
                    ? [{ githubId: node.databaseId, login: node.login }]
                    : [],
            ),
            unresolved: body.data.nodes.filter((node) => node === null).length,
            rateLimit: body.data.rateLimit,
        };
    }

    throw new Error("GitHub batch exhausted retries");
}

async function runWithConcurrency(tasks, limit) {
    const results = new Array(tasks.length);
    let nextIndex = 0;

    async function worker() {
        while (nextIndex < tasks.length) {
            const index = nextIndex++;
            results[index] = await tasks[index]();
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(limit, tasks.length) }, () => worker()),
    );
    return results;
}

async function loadGithubUsers(users) {
    const batches = chunk(users, GITHUB_BATCH_SIZE);
    let completed = 0;
    let unresolved = 0;
    let lastRateLimit = null;
    const results = await runWithConcurrency(
        batches.map((batch) => async () => {
            const result = await loadGithubUserBatch(batch);
            completed++;
            unresolved += result.unresolved;
            lastRateLimit = result.rateLimit;
            if (completed % 25 === 0 || completed === batches.length) {
                console.log(
                    `Resolved ${completed}/${batches.length} GitHub batches; unresolved=${unresolved}; remaining=${lastRateLimit?.remaining ?? "unknown"}`,
                );
            }
            return result.users;
        }),
        GITHUB_CONCURRENCY,
    );
    return { users: results.flat(), unresolved, lastRateLimit };
}

function sqlText(value) {
    return value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}

// Login only ever writes a handle, so NULL is never newer than the snapshot: a
// release took it (rename chains and swaps). A newer sign-in that now holds
// the login is caught by updateSql's holder check.
function unchangedSince(previousUsername) {
    return `(github_username IS ${sqlText(previousUsername)} OR github_username IS NULL)`;
}

// Only rename the same linked account if login hasn't refreshed it since
// export, and skip a login another account holds now (a newer sign-in).
export function updateSql({ id, githubId, previousUsername, githubUsername }) {
    if (!id || !Number.isSafeInteger(githubId) || githubId <= 0)
        throw new Error("Invalid account identity");
    // INDEXED BY fails instead of scanning while migration 0109 is pending.
    return `UPDATE user SET github_username = ${sqlText(githubUsername)}
            WHERE github_id = ${githubId} AND id = ${sqlText(id)}
              AND ${unchangedSince(previousUsername)}
              AND NOT EXISTS (SELECT 1 FROM user AS holder
                  INDEXED BY user_github_username_unique
                  WHERE lower(holder.github_username) = lower(${sqlText(githubUsername)})
                    AND holder.id != ${sqlText(id)});`;
}

// GitHub gave this login to this account, so the accounts the snapshot shows
// holding it give it up, unless a newer sign-in changed them. Runs only when
// updateSql will apply, so a stale snapshot releases nothing.
export function releaseSql({
    id,
    githubId,
    previousUsername,
    githubUsername,
    holderIds,
}) {
    if (!id || !Number.isSafeInteger(githubId) || githubId <= 0)
        throw new Error("Invalid account identity");
    return `UPDATE user SET github_username = NULL
            WHERE id IN (${holderIds.map(sqlText).join(", ")})
              AND lower(github_username) = lower(${sqlText(githubUsername)})
              AND EXISTS (SELECT 1 FROM user WHERE id = ${sqlText(id)}
                  AND github_id = ${githubId}
                  AND ${unchangedSince(previousUsername)});`;
}

// The statements for one change, the update last. Without holders there is
// nothing to release, and an empty id list would make SQLite scan.
export function syncSql(update) {
    return update.holderIds.length
        ? [releaseSql(update), updateSql(update)]
        : [updateSql(update)];
}

// Wrangler may include the command, SQL values and credentials in its error.
export function usernameUpdateError({ stdout, stderr }) {
    const output = `${stderr} ${stdout}`;
    if (/overload|SQLITE_BUSY/i.test(output))
        return new Error(
            "D1 username update failed: database busy or overloaded",
        );
    if (
        /authenticat|authoriz|forbidden|permission|code[: ]+10000\b/i.test(
            output,
        )
    )
        return new Error(
            "D1 username update failed: check Cloudflare credentials and D1 permissions",
        );
    if (/SQLITE_|syntax error|no such (table|column)/i.test(output))
        return new Error("D1 username update failed: SQL or schema error");
    return new Error("D1 username update failed");
}

async function applyUpdates(updates) {
    let changed = 0;
    for (const batch of chunk(updates, D1_WRITE_BATCH_SIZE)) {
        const statements = batch.map(syncSql);
        const { stdout } = await execFileAsync(
            "npx",
            [
                "wrangler",
                "d1",
                "execute",
                "DB",
                "--remote",
                "--env",
                "production",
                "--command",
                statements.flat().join("\n"),
                "--json",
            ],
            { cwd: enterWorkdir },
        ).catch((error) => {
            throw usernameUpdateError(error);
        });
        let results;
        try {
            results = JSON.parse(stdout);
        } catch {
            throw usernameUpdateError({ stdout });
        }
        if (!Array.isArray(results) || results.some((row) => !row?.success))
            throw usernameUpdateError({ stdout });
        if (results.length !== statements.flat().length)
            throw new Error("Incomplete D1 username update");
        // Count only each change's last statement, the update.
        let index = 0;
        for (const change of statements) {
            index += change.length;
            changed += results[index - 1].meta.changes;
        }
    }
    console.log(
        `Updated ${changed} usernames; skipped ${updates.length - changed} stale matches`,
    );
}

async function main() {
    if (!githubToken) {
        throw new Error("GITHUB_TOKEN is required");
    }
    if (!dryRun && !process.env.CLOUDFLARE_API_TOKEN) {
        throw new Error("Missing D1 username sync token");
    }
    console.log(`GitHub username sync (${dryRun ? "dry run" : "live"})`);
    const users = await loadUsers();

    const github = await loadGithubUsers(users);
    const updates = selectUsernameChanges(users, github.users);
    console.log(
        `Resolved ${github.users.length}/${users.length} GitHub users; ${github.unresolved} unresolved; ${updates.length} usernames changed`,
    );

    if (dryRun || updates.length === 0) return;
    await applyUpdates(updates);
}

if (import.meta.main) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}
