#!/usr/bin/env node
// Run only after all D1 pages have been collected. Keep requests below the
// Events API limit and never retry an ambiguous append under the same timestamp.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const { DATASOURCE, TINYBIRD_D1_APPEND_TOKEN } = process.env;
const [, , file, count] = process.argv;
const expected = Number(count);
const url = new URL("https://api.europe-west2.gcp.tinybird.co/v0/events");
url.searchParams.set("name", DATASOURCE);
url.searchParams.set("wait", "true");

async function append(lines) {
    const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${TINYBIRD_D1_APPEND_TOKEN}` },
        redirect: "error",
        signal: AbortSignal.timeout(300000),
        body: lines.join("\n"),
    });
    if (response.status !== 200)
        throw new Error(`Tinybird HTTP ${response.status}`);
    const { successful_rows, quarantined_rows } = await response.json();
    if (successful_rows !== lines.length || quarantined_rows !== 0) {
        throw new Error("Incomplete or quarantined Tinybird batch");
    }
}

if (
    !Number.isSafeInteger(expected) ||
    expected <= 0 ||
    !DATASOURCE ||
    !TINYBIRD_D1_APPEND_TOKEN
) {
    throw new Error("Missing snapshot size, datasource or append token");
}
let batch = [];
let bytes = 0;
let rows = 0;
for await (const line of createInterface({ input: createReadStream(file) })) {
    // jq emits one compact JSON object per line. Preserve its field values.
    if (!line.startsWith("{") || !line.endsWith("}"))
        throw new Error("Invalid snapshot row");
    const row = `{"snapshot_rows":${expected},${line.slice(1)}`;
    const size = Buffer.byteLength(row) + 1;
    if (batch.length && bytes + size > 8_000_000) {
        await append(batch);
        batch = [];
        bytes = 0;
    }
    batch.push(row);
    bytes += size;
    rows++;
}
if (rows !== expected) throw new Error("Incomplete local snapshot");
await append(batch);
