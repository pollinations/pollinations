#!/usr/bin/env node

// Append a full app.json snapshot. Both readers select the latest complete one.
const { readApps } = require("../app-management/app.js");

const TINYBIRD_BASE = "https://api.europe-west2.gcp.tinybird.co";
const DATASOURCE = "app_directory";
const MAX_RETRIES = 3;

function catalogRows() {
    const rows = [];
    for (const app of readApps()) {
        const row = {
            emoji: app.emoji,
            name: app.name,
            web_url: app.url || "",
            screenshot_url: app.screenshotUrl || "",
            description: app.description,
            language: app.language || "",
            category: app.category,
            platform: app.platform,
            github_username: app.githubUsername || "",
            github_user_id: app.githubUserId || "",
            github_repository_url: app.repositoryUrl || "",
            github_repository_stars:
                app.repositoryStars === null ? "" : `⭐${app.repositoryStars}`,
            discord_username: app.discordUsername || "",
            other: app.other || "",
            submitted_date: app.submittedDate || "",
            issue_url: app.issueUrl || "",
            approved_date: app.approvedDate || "",
            byop: app.byop ? "true" : "",
            requests_24h: app.requests24h ? String(app.requests24h) : "",
        };

        // Skip rows with no category and no github_user_id
        if (!row.category && !row.github_user_id) continue;

        rows.push(row);
    }
    return rows;
}

function catalogSnapshot(rows, snapshotId) {
    return rows
        .map((row) =>
            JSON.stringify({
                ...row,
                snapshot_id: snapshotId,
                snapshot_rows: rows.length,
            }),
        )
        .join("\n");
}

async function appendCatalog(rows, token) {
    if (!token) throw new Error("TINYBIRD_CATALOG_APPEND_TOKEN is required");
    if (!rows.length) throw new Error("Refusing to sync an empty catalog");

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        // A retry must never complete an earlier partial batch with duplicate rows.
        const body = catalogSnapshot(rows, Date.now());
        const res = await fetch(
            `${TINYBIRD_BASE}/v0/events?name=${DATASOURCE}&wait=true`,
            {
                method: "POST",
                headers: { Authorization: `Bearer ${token}` },
                body,
            },
        );
        if (res.ok) {
            const { successful_rows, quarantined_rows } = await res.json();
            if (successful_rows !== rows.length || quarantined_rows !== 0) {
                throw new Error(
                    `${successful_rows}/${rows.length} rows ingested, ${quarantined_rows} quarantined`,
                );
            }
            console.log(
                `Synced ${successful_rows} apps to Tinybird ${DATASOURCE}`,
            );
            return;
        }

        const retryable = res.status >= 500 || res.status === 429;
        if (!retryable || attempt === MAX_RETRIES) {
            throw new Error(`Tinybird HTTP ${res.status}`);
        }
        const delay = 200 * 2 ** (attempt - 1);
        console.log(`Retry ${attempt}/${MAX_RETRIES} after ${delay}ms`);
        await new Promise((resolve) => setTimeout(resolve, delay));
    }
}

if (require.main === module) {
    appendCatalog(
        catalogRows(),
        process.env.TINYBIRD_CATALOG_APPEND_TOKEN,
    ).catch((err) => {
        console.error("Sync failed:", err.message);
        process.exitCode = 1;
    });
}

module.exports = { catalogSnapshot };
