import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";
import { MCP_SERVERS } from "../../../shared/registry/mcp.ts";
import { readManifest } from "./discover.cjs";

const root = resolve(import.meta.dirname, "../../..");
export const account = "0f99c64825895fe4f322c34c6c9ca0a8";

export const stagingKv = "fa9b7647c25b4b919c5bb92c58660040";
export const stagingTextBucket = "staging-pollinations-text";

export function databases(dist) {
    return [
        {
            binding: "DB",
            database_name: "staging-pollinations-enter-db",
            database_id: "ca0755e9-72ff-4e05-a42e-3d69d4d224ce",
            migrations_dir: relative(
                dist,
                resolve(root, "enter.pollinations.ai/drizzle"),
            ),
        },
    ];
}

export function isolatedConfig(config) {
    return {
        ...config,
        account_id: account,
        workers_dev: false,
        preview_urls: false,
    };
}

export const mcpIds = [
    "pollinations",
    "pollinations-code",
    "calculators",
    "network",
    "packages",
    "news",
    "research",
    "repo",
    "visuals",
];

export function stagingMcp(id) {
    const { binding } = MCP_SERVERS.find((server) => server.id === id);
    const app = readManifest(
        `apps/mcp/${id === "pollinations-code" ? "code-mode" : id}`,
    );
    const cwd = resolve(root, app.path);
    const { rawConfig: raw } = experimental_readRawConfig({
        config: resolve(cwd, "wrangler.jsonc"),
    });
    // Code Mode names its local Worker separately. Only reuse build settings
    // and binding declarations, never the account, public routes or destinations.
    const { name, observability } = raw.env?.production ?? raw;
    const config = {
        name: `${name}-staging`,
        main: `../${raw.main}`,
        compatibility_date: raw.compatibility_date,
        compatibility_flags: raw.compatibility_flags,
        rules: raw.rules,
        observability,
        browser: raw.browser,
        worker_loaders: raw.worker_loaders,
        ai_search: raw.ai_search,
    };
    if (id === "pollinations" || id === "pollinations-code") {
        config.vars = { POLLINATIONS_BASE_URL: STAGING_WORKERS.gen };
    }
    if (id === "pollinations") {
        config.vars.REFUSAL_SERVICE = "mcp";
        config.ratelimits = [
            {
                name: "IP_RATE_LIMITER",
                namespace_id: "1046",
                simple: raw.ratelimits[0].simple,
            },
        ];
        config.analytics_engine_datasets = [
            {
                binding: "REFUSAL_METRICS",
                dataset: "rate_limit_refusals_staging",
            },
        ];
    }
    if (id === "visuals") {
        config.services = [
            { binding: "MEDIA", service: "media", entrypoint: "MediaUpload" },
        ];
    }
    return { app, cwd, config, service: { binding, service: config.name } };
}

// Manual deployments switch branches and can include local edits. Use the same
// watch paths as production, but compare with the active Worker, not main.
export function mcpTag({ app, config }) {
    const hash = createHash("sha256").update(JSON.stringify(config));
    const files = execFileSync(
        "git",
        [
            "ls-files",
            "-co",
            "--exclude-standard",
            "-z",
            "--",
            app.path,
            ...app.watch,
        ],
        { cwd: root, encoding: "utf8" },
    );
    for (const file of files.split("\0").filter(Boolean).sort()) {
        const path = resolve(root, file);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile())
            hash.update(file).update("\0").update(readFileSync(path));
    }
    return hash.digest("hex").slice(0, 24);
}
