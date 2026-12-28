import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
    REQUIRED_PIPES,
    validatePipeRows,
    validateRevenueShareColumns,
} from "../src/lib/pipeContracts.ts";

export { REQUIRED_PIPES } from "../src/lib/pipeContracts.ts";

// Deployment configuration check only: CI never authenticates to Google.
export function checkDriveBinding(secrets) {
    try {
        const credentials = JSON.parse(
            secrets.ECONOMICS_GOOGLE_DRIVE_CREDENTIALS,
        );
        if (
            typeof credentials.client_email !== "string" ||
            !credentials.client_email ||
            typeof credentials.private_key !== "string" ||
            !credentials.private_key
        )
            throw new Error();
    } catch {
        throw new Error(
            "ECONOMICS_GOOGLE_DRIVE_CREDENTIALS must be configured before deployment; verify Drive access separately in the private environment.",
        );
    }
}

export async function checkTinybirdContract({
    api,
    token,
    pollenPipe = "economics_pollen_usage_api",
    fetchImpl = fetch,
}) {
    if (
        ![
            "economics_pollen_usage_api",
            "economics_pollen_usage_snapshot_api",
        ].includes(pollenPipe)
    ) {
        throw new Error("Unsupported credit usage endpoint");
    }
    const failures = [];
    for (const pipe of REQUIRED_PIPES) {
        const endpoint =
            pipe === "economics_pollen_usage_api" ? pollenPipe : pipe;
        // Avoid rebuilding revenue share on every deploy. The dashboard validates rows on load.
        const schemaOnly = pipe === "economics_revenue_share_api";
        const url = new URL(`${api}/v0/pipes/${endpoint}.json`);
        if (schemaOnly) url.searchParams.set("q", "SELECT * FROM _ LIMIT 0");
        let response;
        try {
            response = await fetchImpl(url.href, {
                headers: { Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(30_000),
            });
        } catch {
            failures.push(`${pipe}: request failed`);
            continue;
        }
        if (!response.ok) {
            failures.push(`${pipe}: HTTP ${response.status}`);
            continue;
        }
        let body;
        try {
            body = await response.json();
        } catch {
            failures.push(`${pipe}: invalid JSON`);
            continue;
        }
        if (!Array.isArray(body?.data)) {
            failures.push(`${pipe}: invalid shape`);
            continue;
        }
        try {
            if (schemaOnly) {
                if (body.data.length || !Array.isArray(body.meta))
                    throw new Error(`${pipe}: expected column metadata only`);
                validateRevenueShareColumns(body.meta);
            } else if (body.data.length === 0) {
                failures.push(`${pipe}: no rows`);
            } else {
                validatePipeRows(pipe, body.data);
            }
        } catch (error) {
            // Shared validators report field names only, never source payloads.
            failures.push(error.message);
        }
    }
    if (failures.length) {
        throw new Error(
            `Economics Tinybird contract is not ready: ${failures.join("; ")}`,
        );
    }
}

async function main() {
    const { values } = parseArgs({
        options: {
            "secrets-file": { type: "string" },
            "pollen-pipe": { type: "string" },
            "require-drive-binding": { type: "boolean", default: false },
        },
    });
    if (!values["secrets-file"]) throw new Error("--secrets-file is required");
    const secrets = JSON.parse(await readFile(values["secrets-file"], "utf8"));
    if (values["require-drive-binding"]) checkDriveBinding(secrets);
    const token = secrets.TINYBIRD_ECONOMICS_READ_TOKEN;
    if (!token) throw new Error("Tinybird read token unavailable");
    await checkTinybirdContract({
        api: "https://api.europe-west2.gcp.tinybird.co",
        token,
        pollenPipe: values["pollen-pipe"],
    });
    console.log("Economics Tinybird read contract is ready.");
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    await main();
}
