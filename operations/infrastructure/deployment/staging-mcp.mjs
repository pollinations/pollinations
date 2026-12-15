import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";
import { MCP_SERVERS } from "../../../shared/registry/mcp.ts";
import { readManifest } from "./discover.cjs";

const root = resolve(import.meta.dirname, "../../..");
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
    const {
        main,
        compatibility_date,
        compatibility_flags,
        rules,
        env: { staging },
    } = experimental_readRawConfig({
        config: resolve(cwd, "wrangler.jsonc"),
    }).rawConfig;
    // Take only the private Worker settings. The original targets the legacy account.
    const config = {
        name: staging.name,
        main: `../${main}`,
        compatibility_date,
        compatibility_flags,
        rules,
        observability: staging.observability,
        ratelimits: staging.ratelimits,
        browser: staging.browser,
        worker_loaders: staging.worker_loaders,
        ai_search: staging.ai_search,
        analytics_engine_datasets: staging.analytics_engine_datasets,
        vars: staging.vars?.POLLINATIONS_BASE_URL && {
            ...staging.vars,
            POLLINATIONS_BASE_URL: STAGING_WORKERS.gen,
        },
        services: staging.services?.map((service) => {
            if (service.binding !== "MEDIA")
                throw new Error(`Unexpected service for ${id}`);
            return { ...service, service: "media" };
        }),
    };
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
