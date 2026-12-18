import { execFileSync } from "node:child_process";
import {
    appendFileSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseLogLevel } from "@logtape/logtape";
import { experimental_readRawConfig } from "wrangler";
import {
    STAGING_PLAY_CLIENT_ID,
    STAGING_WORKERS,
} from "../../../shared/public-urls.ts";
import { dashboardPaths, enterPages } from "./staging-pages.mjs";
import {
    account,
    isolatedConfig,
    mcpIds,
    mcpTag,
    stagingMcp,
} from "./staging-workers.mjs";

// Deploy only the isolated configs. The base Wrangler files target the production account.
const { values } = parseArgs({
    options: {
        service: { type: "string" },
        generation: { type: "boolean" },
        media: { type: "boolean" },
        composio: { type: "boolean" },
        publish: { type: "boolean" },
        website: { type: "boolean" },
    },
});
const root = resolve(import.meta.dirname, "../../..");
const kv = "fa9b7647c25b4b919c5bb92c58660040";
const { HOME, PATH, TMPDIR, USER } = process.env;
const env = {
    HOME,
    PATH,
    TMPDIR,
    USER,
    CI: "true",
    VITE_STAGING_LABEL: process.env.VITE_STAGING_LABEL ?? "LOCAL",
    CLOUDFLARE_ACCOUNT_ID: account,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
};

function databases(dist) {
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
const selected = [
    values.service,
    ...["composio", "media", "website"].filter((name) => values[name]),
].filter(Boolean);
const service = selected[0] ?? (values.publish ? "all" : "api");
const plans = {
    all: [
        "media",
        "composio",
        "enter",
        "mcp",
        "gen",
        "website",
        "staging-gate",
    ],
    api: ["enter", "mcp", "gen"],
    gen: ["mcp", "gen"],
};
if (
    selected.length > 1 ||
    !(Object.hasOwn(plans, service) || plans.all.includes(service))
)
    throw new Error("Choose one staging service");
if (values.publish && service !== "all")
    throw new Error("Publish all staging services together with --service all");
const token =
    process.env.GITHUB_ACTIONS &&
    process.env.CLOUDFLARE_API_TOKEN_ISOLATED_STAGING;
if (values.publish && process.env.GITHUB_ACTIONS && !token)
    throw new Error("Missing CLOUDFLARE_API_TOKEN_ISOLATED_STAGING");
const plan = plans[service] ?? [service];
const mcp = plan.includes("mcp") ? mcpIds.map(stagingMcp) : [];
const deployments = [];
for (const name of plan) {
    if (name === "mcp") {
        for (const worker of mcp)
            queue(resolve(worker.cwd, "dist"), worker.config, mcpTag(worker));
    } else if (name === "composio") deployComposio();
    else if (name === "media") deployMedia();
    else if (name === "website") deployWebsite();
    else if (name === "staging-gate") {
        const dist = resolve(import.meta.dirname, "../staging");
        deployments.push({ dist, path: resolve(dist, "wrangler.toml") });
    } else deployApi(name);
}

// Finish dependency checks before changing the staging database.
const pending = deployments.filter((item) => {
    if (!item.tag || !values.publish || currentTag(item) !== item.tag)
        return true;
    console.log("Unchanged", item.config.name);
    return false;
});
const installs = new Set();
for (const item of pending) {
    if (!item.tag) continue;
    if (item.config.vars?.POLLINATIONS_BASE_URL)
        installs.add(resolve(root, "packages/mcp"));
    installs.add(resolve(item.dist, ".."));
}
for (const cwd of installs) {
    if (values.publish || !existsSync(resolve(cwd, "node_modules")))
        execFileSync("npm", ["ci", "--workspaces=false", "--ignore-scripts"], {
            cwd,
            env,
            stdio: "inherit",
        });
}
const db = pending.find((item) => item.config?.d1_databases);
if (values.publish && db)
    wrangler(db, ["d1", "migrations", "apply", "DB", "--remote"]);
for (const item of pending) {
    wrangler(item, [
        "deploy",
        ...(item.tag ? ["--tag", item.tag] : []),
        ...(values.publish ? [] : ["--dry-run"]),
    ]);
}
if (values.publish)
    execFileSync(
        process.execPath,
        [
            resolve(import.meta.dirname, "check-isolated-staging.mjs"),
            "--login",
            ...(plan.includes("mcp") ? ["--mcp"] : []),
            ...(plan.includes("gen") ? [] : ["--skip-generation"]),
            ...(values.generation ? ["--generation"] : []),
        ],
        { cwd: root, env, stdio: "inherit" },
    );

function deployComposio() {
    const dist = resolve(root, "apps/mcp/composio/dist");
    queue(dist, {
        name: "composio-staging",
        main: "../entrypoint.js",
        compatibility_date: "2026-08-26",
        compatibility_flags: ["nodejs_compat"],
        keep_vars: true,
    });
}

function deployMedia() {
    const dist = resolve(root, "media.pollinations.ai/dist");
    const {
        compatibility_date,
        compatibility_flags,
        env: {
            staging: { ratelimits, vars, services },
        },
    } = experimental_readRawConfig({
        config: resolve(root, "media.pollinations.ai/wrangler.toml"),
    }).rawConfig;

    queue(dist, {
        name: "media",
        main: "../src/index.ts",
        tsconfig: "../tsconfig.json",
        compatibility_date,
        compatibility_flags,
        ratelimits,
        vars: { ...vars, MEDIA_ORIGIN: STAGING_WORKERS.media },
        d1_databases: databases(dist),
        r2_buckets: [
            {
                binding: "MEDIA_BUCKET",
                bucket_name: "staging-pollinations-media",
            },
        ],
        services,
    });
}

function deployWebsite() {
    const cwd = resolve(root, "pollinations.ai");
    const dist = resolve(cwd, "dist/isolated-staging");
    execFileSync("npm", ["run", "build:staging"], {
        cwd,
        env,
        stdio: "inherit",
    });
    appendFileSync(
        resolve(dist, "client/_headers"),
        `
  X-Robots-Tag: noindex, nofollow
  Content-Security-Policy: default-src 'self'; connect-src 'self' ${STAGING_WORKERS.enter} ${STAGING_WORKERS.gen}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' ${STAGING_WORKERS.media} ${STAGING_WORKERS.enter} data: blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; worker-src 'none'
`,
    );
    queue(dist, {
        name: "website",
        compatibility_date: "2025-11-01",
        assets: {
            directory: "./client",
            not_found_handling: "single-page-application",
        },
    });
}

function deployApi(name) {
    const cwd = resolve(root, `${name}.pollinations.ai`);
    execFileSync("npm", ["run", "build:staging"], {
        cwd,
        env,
        stdio: "inherit",
    });
    const dist = resolve(cwd, "dist", `pollinations_${name}`);
    const {
        compatibility_date,
        compatibility_flags,
        rules,
        ratelimits,
        queues,
        vars,
    } = JSON.parse(readFileSync(resolve(dist, "wrangler.json"), "utf8"));
    const config = {
        name,
        main: "preview.mjs",
        routes: [
            {
                pattern: new URL(STAGING_WORKERS[name]).hostname,
                custom_domain: true,
            },
        ],
        no_bundle: true,
        rules,
        compatibility_date,
        compatibility_flags,
        ratelimits,
        ...(name === "enter" && {
            services: [
                { binding: "MEDIA", service: "media" },
                { binding: "COMPOSIO_MCP", service: "composio-staging" },
                {
                    binding: "MEDIA_LIBRARY",
                    service: "media",
                    entrypoint: "MediaLibrary",
                },
            ],
            assets: {
                directory: "../client",
                binding: "DASHBOARD",
                run_worker_first: true,
            },
        }),
        // Keep the Cloudflare STAGING_ALLOWED_EMAILS setting on Enter and Gen.
        // Set the same list on both. Empty email and ID lists deny all accounts.
        keep_vars: true,
        vars: {
            ENVIRONMENT: "staging",
            LOG_LEVEL: parseLogLevel("warning"),
            LOG_FORMAT: "json",
            BETTER_AUTH_URL: STAGING_WORKERS.enter,
            ...(name === "enter" && {
                GEN_BASE_URL: STAGING_WORKERS.gen,
                PLAY_CLIENT_ID: STAGING_PLAY_CLIENT_ID,
                STRIPE_MODE: "sandbox",
                STRIPE_SUCCESS_URL: STAGING_WORKERS.enter,
                STRIPE_PMC: vars.STRIPE_PMC,
                STRIPE_AUTO_TOP_UP_PMC_ID: vars.STRIPE_AUTO_TOP_UP_PMC_ID,
            }),
            PREVIEW_SERVICE: name,
            TINYBIRD_INGEST_URL: vars.TINYBIRD_INGEST_URL,
            ...(name === "gen" && {
                PREVIEW_GENERATION: values.generation ? "on" : "off",
                BEDROCK_SHIELD_INLINE: vars.BEDROCK_SHIELD_INLINE,
                // Bedrock uses the existing AWS_REGION (also us-east-1).
                BEDROCK_GUARDRAIL_ID: vars.BEDROCK_GUARDRAIL_ID,
                BEDROCK_GUARDRAIL_VERSION: vars.BEDROCK_GUARDRAIL_VERSION,
                BEDROCK_SENSITIVE_GUARDRAIL_ID:
                    vars.BEDROCK_SENSITIVE_GUARDRAIL_ID,
                BEDROCK_SENSITIVE_GUARDRAIL_VERSION:
                    vars.BEDROCK_SENSITIVE_GUARDRAIL_VERSION,
            }),
        },
        triggers: {
            crons:
                name === "gen"
                    ? ["* * * * *", "*/5 * * * *"]
                    : ["*/15 * * * *"],
        },
        d1_databases: databases(dist),
        kv_namespaces: [
            { binding: "KV", id: kv },
            // Same convention as Enter staging. Setup holds only read the
            // reserved hold:<domain> and release:<domain> keys.
            ...(name === "enter" ? [{ binding: "SETUP_HOLDS", id: kv }] : []),
        ],
        ...(name === "gen" && {
            services: [
                { binding: "ENTER", service: "enter" },
                { binding: "ZONOS3_CONTAINER", service: "pollinations-zonos" },
                ...mcp.map((worker) => worker.service),
                { binding: "MEDIA_SCHEMA", service: "media" },
                {
                    binding: "MEDIA",
                    service: "media",
                    entrypoint: "MediaUpload",
                },
            ],
            queues,
            r2_buckets: [
                {
                    binding: "TEXT_BUCKET",
                    bucket_name: "staging-pollinations-text",
                },
            ],
            durable_objects: {
                bindings: [
                    {
                        name: "SANDBOX_CAPACITY",
                        class_name: "SandboxCapacity",
                    },
                    {
                        name: "GENERATION_COORDINATOR",
                        class_name: "GenerationCoordinatorV2",
                    },
                ],
            },
            migrations: [
                { tag: "v1", new_sqlite_classes: ["CommunityCatalog"] },
                { tag: "v2", new_sqlite_classes: ["GenerationCoordinatorV2"] },
                // Gen now refreshes the community catalog directly into KV.
                {
                    tag: "v3",
                    new_sqlite_classes: ["SandboxCapacity"],
                    deleted_classes: ["CommunityCatalog"],
                },
            ],
        }),
    };
    copyFileSync(
        resolve(import.meta.dirname, "preview.mjs"),
        resolve(dist, "preview.mjs"),
    );
    writeFileSync(
        resolve(dist, "staging-pages.mjs"),
        `export const { dashboardPaths, enterPages, mcpIds } = ${JSON.stringify({ dashboardPaths, enterPages, mcpIds })};`,
    );
    queue(dist, config);
}

function queue(dist, config, tag) {
    mkdirSync(dist, { recursive: true });
    const path = resolve(dist, "wrangler.isolated-staging.json");
    writeFileSync(path, JSON.stringify(isolatedConfig(config), null, 2));
    deployments.push({ dist, path, config, tag });
}

function wrangler({ dist, path }, args, json = false) {
    const result = execFileSync(
        resolve(root, "node_modules/.bin/wrangler"),
        [
            ...args,
            "--config",
            path,
            ...(process.env.GITHUB_ACTIONS
                ? []
                : ["--profile", "myceli-staging-deploy"]),
            ...(json ? ["--json"] : []),
        ],
        {
            cwd: dist,
            env:
                token && values.publish
                    ? { ...env, CLOUDFLARE_API_TOKEN: token }
                    : env,
            stdio: json ? "pipe" : "inherit",
            encoding: "utf8",
        },
    );
    if (json) return JSON.parse(result);
}

function currentTag(item) {
    let deployment;
    try {
        deployment = wrangler(item, ["deployments", "status"], true);
    } catch (error) {
        if (/\b10007\b|has no deployments/.test(error.stderr + error.stdout))
            return;
        throw new Error(
            `Could not check the active deployment of ${item.config.name}`,
        );
    }
    const active = deployment.versions.find((v) => v.percentage === 100);
    if (!active)
        throw new Error(`Unexpected traffic split for ${item.config.name}`);
    const version = wrangler(
        item,
        ["versions", "view", active.version_id],
        true,
    );
    return version.annotations?.["workers/tag"];
}
