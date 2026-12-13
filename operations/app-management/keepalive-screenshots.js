#!/usr/bin/env node

const { readApps } = require("./app.js");

const CONCURRENCY = 10;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SCREENSHOT_BYTES = 15 * 1024 * 1024;

async function consume(response, maxBytes = MAX_SCREENSHOT_BYTES) {
    if (!response.body) return;
    const reader = response.body.getReader();
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel("Response exceeded byte limit");
                throw new Error(`Response exceeded ${maxBytes} bytes`);
            }
        }
    } finally {
        reader.releaseLock();
    }
}

async function keepalive(
    apps,
    fetchMedia = fetch,
    runId = Date.now(),
    {
        timeoutMs = REQUEST_TIMEOUT_MS,
        maxBytes = MAX_SCREENSHOT_BYTES,
    } = {},
) {
    const urls = [
        ...new Set(apps.map((app) => app.screenshotUrl).filter(Boolean)),
    ];
    const failures = [];
    let nextIndex = 0;

    async function worker() {
        while (nextIndex < urls.length) {
            const index = nextIndex++;
            const sourceUrl = urls[index];
            const url = new URL(sourceUrl);
            url.searchParams.set("keepalive", String(runId));

            try {
                const response = await fetchMedia(url, {
                    cache: "no-store",
                    headers: { "Cache-Control": "no-cache" },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (!response.ok) {
                    await response.body?.cancel?.().catch?.(() => {});
                    failures.push(`${sourceUrl}: HTTP ${response.status}`);
                    continue;
                }
                await consume(response, maxBytes);
            } catch (error) {
                failures.push(
                    `${sourceUrl}: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker),
    );

    if (failures.length) {
        throw new Error(
            `Failed to refresh ${failures.length} of ${urls.length} screenshot(s):\n${failures.join("\n")}`,
        );
    }

    return urls.length;
}

async function main() {
    const count = await keepalive(readApps());
    console.log(`Refreshed ${count} community app screenshot(s)`);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}

module.exports = {
    MAX_SCREENSHOT_BYTES,
    REQUEST_TIMEOUT_MS,
    keepalive,
};
