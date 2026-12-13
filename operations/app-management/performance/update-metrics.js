#!/usr/bin/env node

/**
 * Update app metrics in operations/app-management/app.json:
 *   - GitHub stars (from GitHub API)
 *   - BYOP status (from Tinybird — apps using secret API keys)
 *   - Request count in last 24h (from Tinybird — by referrer domain)
 *
 * Usage: node operations/app-management/performance/update-metrics.js [options]
 *   --dry-run    Show changes without modifying files
 *   --verbose    Show detailed output
 *
 * Env vars:
 *   GITHUB_TOKEN         Optional, for GitHub API rate limits
 *   TINYBIRD_READ_TOKEN  Optional, for BYOP + request metrics (skipped if missing)
 */

const https = require("node:https");
const { APP_FILE, readApps, writeApps } = require("../app.js");

const GITHUB_API = "api.github.com";
const TINYBIRD_HOST = "api.europe-west2.gcp.tinybird.co";
const MAX_GITHUB_RESPONSE_BYTES = 1 * 1024 * 1024; // 1 MiB
const MAX_TINYBIRD_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function parseGitHubRepo(repositoryUrl) {
    if (typeof repositoryUrl !== "string" || !repositoryUrl.trim()) return null;
    let parsed;
    try {
        parsed = new URL(repositoryUrl.trim());
    } catch {
        return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
        parsed.protocol !== "https:" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        (host !== "github.com" && host !== "www.github.com")
    ) {
        return null;
    }
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/, "");
    if (
        owner === "." ||
        owner === ".." ||
        repo === "." ||
        repo === ".." ||
        !GITHUB_OWNER_RE.test(owner) ||
        !GITHUB_REPO_RE.test(repo)
    ) {
        return null;
    }
    return { owner, repo };
}

function readBoundedStream(res, req, maxBytes, onDone, onLimit) {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    res.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
            settled = true;
            req.destroy();
            onLimit();
            return;
        }
        chunks.push(buf);
    });
    res.on("end", () => {
        if (settled) return;
        settled = true;
        onDone(Buffer.concat(chunks).toString("utf8"));
    });
}

const colors = {
    red: "\x1b[31m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    cyan: "\x1b[36m",
    reset: "\x1b[0m",
    bold: "\x1b[1m",
};

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const verbose = args.includes("--verbose");

function extractHostname(url) {
    try {
        return new URL(url).hostname.replace(/^www\./, "");
    } catch {
        return "";
    }
}

function loadApps() {
    const catalog = readApps();
    const apps = catalog.map((app) => {
        // GitHub info is optional — some apps don't have repos
        const parsedRepo = parseGitHubRepo(app.repositoryUrl);
        const owner = parsedRepo ? parsedRepo.owner : null;
        const repo = parsedRepo ? parsedRepo.repo : null;

        return {
            catalogApp: app,
            owner,
            repo,
            webUrlHostname: extractHostname(app.url),
            githubUsername: app.githubUsername,
            githubUserId: app.githubUserId,
            currentStars: app.repositoryStars,
            currentBYOP: app.byop,
            currentRequests: app.requests24h,
        };
    });

    return { catalog, apps };
}

function fetchRepoStars(owner, repo) {
    if (
        !owner ||
        !repo ||
        owner === "." ||
        owner === ".." ||
        repo === "." ||
        repo === ".." ||
        !GITHUB_OWNER_RE.test(owner) ||
        !GITHUB_REPO_RE.test(repo)
    ) {
        return Promise.resolve({
            exists: false,
            stars: 0,
            error: "invalid repo",
        });
    }
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(value);
        };
        const options = {
            hostname: GITHUB_API,
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
            method: "GET",
            headers: {
                "User-Agent": "pollinations-metrics-updater/1.0",
                Accept: "application/vnd.github.v3+json",
            },
        };

        if (process.env.GITHUB_TOKEN) {
            options.headers.Authorization = `token ${process.env.GITHUB_TOKEN}`;
        }

        const req = https.request(options, (res) => {
            readBoundedStream(
                res,
                req,
                MAX_GITHUB_RESPONSE_BYTES,
                (data) => {
                    if (res.statusCode === 404) {
                        finish({ exists: false, stars: 0 });
                    } else if (res.statusCode === 200) {
                        try {
                            const json = JSON.parse(data);
                            finish({
                                exists: true,
                                stars: json.stargazers_count || 0,
                            });
                        } catch {
                            finish({
                                exists: true,
                                stars: 0,
                                error: "parse error",
                            });
                        }
                    } else if (res.statusCode === 403) {
                        finish({
                            exists: true,
                            stars: 0,
                            error: "rate limited",
                        });
                    } else {
                        finish({
                            exists: true,
                            stars: 0,
                            error: `status ${res.statusCode}`,
                        });
                    }
                },
                () =>
                    finish({
                        exists: true,
                        stars: 0,
                        error: "response too large",
                    }),
            );
        });

        const deadline = setTimeout(() => {
            req.destroy();
            finish({ exists: true, stars: 0, error: "timeout" });
        }, 10000);

        req.on("error", (err) => {
            finish({ exists: true, stars: 0, error: err.message });
        });

        req.setTimeout(10000, () => {
            req.destroy();
            finish({ exists: true, stars: 0, error: "timeout" });
        });

        req.end();
    });
}

/**
 * Fetch a Tinybird pipe endpoint. Returns parsed JSON response or null on error.
 */
function fetchTinybirdPipe(pipeName) {
    const token = process.env.TINYBIRD_READ_TOKEN;
    if (!token) return Promise.resolve(null);

    return new Promise((resolve) => {
        const options = {
            hostname: TINYBIRD_HOST,
            path: `/v0/pipes/${pipeName}.json`,
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
            },
        };

        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve(value);
        };
        const req = https.request(options, (res) => {
            readBoundedStream(
                res,
                req,
                MAX_TINYBIRD_RESPONSE_BYTES,
                (data) => {
                    if (res.statusCode === 200) {
                        try {
                            finish(JSON.parse(data));
                        } catch {
                            finish(null);
                        }
                    } else {
                        if (verbose) {
                            console.log(
                                `${colors.yellow}⚠ Tinybird pipe ${pipeName} failed: status ${res.statusCode}${colors.reset}`,
                            );
                            if (data)
                                console.log(
                                    `  Response: ${data.substring(0, 200)}`,
                                );
                        }
                        finish(null);
                    }
                },
                () => finish(null),
            );
        });

        const deadline = setTimeout(() => {
            req.destroy();
            finish(null);
        }, 30000);

        req.on("error", (err) => {
            if (verbose) {
                console.log(
                    `${colors.yellow}⚠ Tinybird pipe error: ${err.message}${colors.reset}`,
                );
            }
            finish(null);
        });

        req.setTimeout(30000, () => {
            req.destroy();
            finish(null);
        });

        req.end();
    });
}

async function fetchTinybirdRows(pipeName) {
    return (await fetchTinybirdPipe(pipeName))?.data ?? [];
}

/**
 * Build a lookup from catalog app to its BYOP request count (null when the
 * app is not BYOP). App Key rows name the credited catalog URL and its owner's
 * GitHub ID; rows from keys without an App Key name a hostname and no owner.
 */
function byopLookup(byopRows, countRows) {
    const rowId = (row) =>
        `${row.app_url || row.hostname} ${row.github_user_id}`;
    const byopIds = new Set(byopRows.map(rowId));
    const counts = new Map(countRows.map((row) => [rowId(row), row.requests]));
    return (app) => {
        const ids = [
            `${app.url} ${app.githubUserId}`,
            `${extractHostname(app.url)} `,
        ];
        if (!ids.some((id) => byopIds.has(id))) return null;
        return ids.reduce((sum, id) => sum + (counts.get(id) || 0), 0);
    };
}

async function fetchTinybirdCounts(pipeName, keyField) {
    const rows = (await fetchTinybirdPipe(pipeName))?.data ?? [];
    return new Map(
        rows
            .filter((row) => row[keyField])
            .map((row) => [String(row[keyField]), row.requests]),
    );
}

async function main() {
    console.log(`${colors.bold}📊 Apps Metrics Updater${colors.reset}\n`);

    if (dryRun) {
        console.log(
            `${colors.yellow}[DRY RUN] No files will be modified${colors.reset}\n`,
        );
    }

    const { catalog, apps } = loadApps();

    console.log(`Found ${apps.length} apps\n`);

    // Fetch Tinybird metrics (bulk, no per-app calls)
    const hasTinybird = !!process.env.TINYBIRD_READ_TOKEN;
    let byopRequests = () => null;
    let requestCounts = new Map();

    if (hasTinybird) {
        console.log(
            `${colors.cyan}Fetching Tinybird metrics...${colors.reset}`,
        );
        const [byopRows, counts, byopCountRows] = await Promise.all([
            fetchTinybirdRows("app_byop_hostnames"),
            fetchTinybirdCounts("app_request_counts", "github_user_id"),
            fetchTinybirdRows("app_byop_request_counts"),
        ]);
        byopRequests = byopLookup(byopRows, byopCountRows);
        requestCounts = counts;
        console.log(
            `  BYOP apps: ${byopRows.length}, GitHub users with requests: ${requestCounts.size}, BYOP apps with requests: ${byopCountRows.length}\n`,
        );
    } else {
        console.log(
            `${colors.yellow}TINYBIRD_READ_TOKEN not set — skipping BYOP and request metrics${colors.reset}\n`,
        );
    }

    const stats = {
        starsUpdated: 0,
        starsDeleted: 0,
        starsUnchanged: 0,
        starsErrors: 0,
        byopUpdated: 0,
        requestsUpdated: 0,
    };
    const changes = [];

    // Process each app
    for (let i = 0; i < apps.length; i++) {
        const app = apps[i];

        // --- Stars (only for apps with GitHub repos) ---
        if (app.owner && app.repo) {
            if (!verbose) {
                process.stdout.write(
                    `\rStars progress: ${i + 1}/${apps.length}`,
                );
            }

            const result = await fetchRepoStars(app.owner, app.repo);

            if (result.error) {
                if (verbose) {
                    console.log(
                        `${colors.yellow}⚠ ${app.owner}/${app.repo}: ${result.error}${colors.reset}`,
                    );
                }
                stats.starsErrors++;
            } else if (!result.exists) {
                if (verbose) {
                    console.log(
                        `${colors.red}❌ ${app.owner}/${app.repo}: repo deleted${colors.reset}`,
                    );
                }
                stats.starsDeleted++;
                if (app.currentStars !== null) {
                    changes.push({
                        app,
                        field: "stars",
                        newValue: null,
                    });
                }
            } else {
                const newStars = result.stars || null;
                if (newStars !== app.currentStars) {
                    if (verbose) {
                        console.log(
                            `${colors.green}⭐ ${app.owner}/${app.repo}: ${app.currentStars || "(none)"} → ${newStars || "(none)"}${colors.reset}`,
                        );
                    }
                    stats.starsUpdated++;
                    changes.push({
                        app,
                        field: "stars",
                        newValue: newStars,
                    });
                } else {
                    stats.starsUnchanged++;
                }
            }

            // rate limit respect
            await new Promise((r) => setTimeout(r, 100));
        }

        // --- BYOP (App Key traffic by catalog URL, other keys by hostname) ---
        const byopCount = byopRequests(app.catalogApp);
        if (hasTinybird && app.webUrlHostname) {
            const newBYOP = byopCount !== null;
            if (newBYOP !== app.currentBYOP) {
                if (verbose) {
                    console.log(
                        `${colors.green}🔑 ${app.webUrlHostname}: BYOP ${app.currentBYOP || "(none)"} → ${newBYOP || "(none)"}${colors.reset}`,
                    );
                }
                stats.byopUpdated++;
                changes.push({ app, field: "byop", newValue: newBYOP });
            }
        }

        // --- Requests ---
        // BYOP apps: count ALL requests through the app's API keys
        // Non-BYOP apps: count requests by the developer's GitHub user ID
        if (hasTinybird) {
            let count = 0;
            let label = "";
            if (byopCount !== null && app.webUrlHostname) {
                count = byopCount;
                label = app.webUrlHostname;
            } else if (app.githubUserId) {
                count = requestCounts.get(app.githubUserId) || 0;
                label = app.githubUsername;
            }
            const newRequests = count;
            if (newRequests !== app.currentRequests) {
                if (verbose) {
                    console.log(
                        `${colors.green}📈 ${label}: requests ${app.currentRequests || "(none)"} → ${newRequests || "(none)"}${colors.reset}`,
                    );
                }
                stats.requestsUpdated++;
                changes.push({
                    app,
                    field: "requests",
                    newValue: newRequests,
                });
            }
        }
    }

    if (!verbose) console.log("\n");

    // Apply changes to the catalog and write it once.
    if (!dryRun && changes.length > 0) {
        const catalogField = {
            stars: "repositoryStars",
            byop: "byop",
            requests: "requests24h",
        };
        for (const { app, field, newValue } of changes) {
            app.catalogApp[catalogField[field]] = newValue;
        }

        writeApps(catalog);
        console.log(`${colors.green}✅ Updated ${APP_FILE}${colors.reset}\n`);
    }

    // Summary
    console.log(`${colors.bold}📊 Summary${colors.reset}`);
    console.log(
        `${colors.green}⭐ Stars updated: ${stats.starsUpdated}${colors.reset}`,
    );
    console.log(
        `${colors.red}❌ Deleted repos: ${stats.starsDeleted}${colors.reset}`,
    );
    console.log(
        `${colors.cyan}- Stars unchanged: ${stats.starsUnchanged}${colors.reset}`,
    );
    console.log(
        `${colors.yellow}⚠ Stars errors: ${stats.starsErrors}${colors.reset}`,
    );
    if (hasTinybird) {
        console.log(
            `${colors.green}🔑 BYOP updated: ${stats.byopUpdated}${colors.reset}`,
        );
        console.log(
            `${colors.green}📈 Requests updated: ${stats.requestsUpdated}${colors.reset}`,
        );
    }

    if (changes.length > 0) {
        console.log(`\n${colors.bold}Changes:${colors.reset}`);
        for (const c of changes.slice(0, 30)) {
            const icon =
                c.field === "stars" ? "⭐" : c.field === "byop" ? "🔑" : "📈";
            const label = c.app.owner
                ? `${c.app.owner}/${c.app.repo}`
                : c.app.githubUsername || c.app.webUrlHostname;
            console.log(
                `  ${icon} ${label}: ${c.field} → ${c.newValue || "(empty)"}`,
            );
        }
        if (changes.length > 30) {
            console.log(`  ... and ${changes.length - 30} more`);
        }
    }

    return 0;
}

module.exports = { byopLookup, parseGitHubRepo, readBoundedStream };

if (require.main === module) {
    main()
        .then((code) => process.exit(code))
        .catch((err) => {
            console.error(
                `${colors.red}Fatal error: ${err.message}${colors.reset}`,
            );
            process.exit(1);
        });
}
