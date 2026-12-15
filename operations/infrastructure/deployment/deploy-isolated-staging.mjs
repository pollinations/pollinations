import { execFileSync } from "node:child_process";
import {
    appendFileSync,
    copyFileSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseLogLevel } from "@logtape/logtape";
import { experimental_readRawConfig } from "wrangler";
import {
    STAGING_PLAY_CLIENT_ID,
    STAGING_WORKERS,
} from "../../../shared/public-urls.ts";
import { dashboardPaths, enterPages } from "./staging-pages.mjs";

// Keep isolated staging separate from the legacy account. Never deploy
// Vite's original config here: it targets the account containing production.
const { values } = parseArgs({
    options: {
        generation: { type: "boolean" },
        media: { type: "boolean" },
        composio: { type: "boolean" },
        publish: { type: "boolean" },
        website: { type: "boolean" },
    },
});
const root = resolve(import.meta.dirname, "../../..");
const account = "0f99c64825895fe4f322c34c6c9ca0a8";
const kv = "fa9b7647c25b4b919c5bb92c58660040";
const { HOME, PATH, TMPDIR, USER } = process.env;
const env = {
    HOME,
    PATH,
    TMPDIR,
    USER,
    CI: "true",
    CLOUDFLARE_ACCOUNT_ID: account,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
};

const databases = [
    {
        binding: "DB",
        database_name: "staging-pollinations-enter-db",
        database_id: "ca0755e9-72ff-4e05-a42e-3d69d4d224ce",
    },
];
if (values.composio) {
    const dist = resolve(root, "apps/mcp/composio/dist");
    mkdirSync(dist, { recursive: true });
    deploy(dist, {
        name: "composio-staging",
        main: "../entrypoint.js",
        compatibility_date: "2026-08-26",
        compatibility_flags: ["nodejs_compat"],
        keep_vars: true,
    });
} else if (values.media) {
    const dist = resolve(root, "media.pollinations.ai/dist");
    mkdirSync(dist, { recursive: true });
    const {
        compatibility_date,
        compatibility_flags,
        env: {
            staging: { ratelimits, vars, services },
        },
    } = experimental_readRawConfig({
        config: resolve(root, "media.pollinations.ai/wrangler.toml"),
    }).rawConfig;

    deploy(dist, {
        name: "media",
        main: "../src/index.ts",
        tsconfig: "../tsconfig.json",
        compatibility_date,
        compatibility_flags,
        ratelimits,
        vars: { ...vars, MEDIA_ORIGIN: STAGING_WORKERS.media },
        d1_databases: databases,
        r2_buckets: [
            {
                binding: "MEDIA_BUCKET",
                bucket_name: "staging-pollinations-media",
            },
        ],
        services: services.map((binding) => ({ ...binding, service: "enter" })),
    });
} else if (values.website) {
    const cwd = resolve(root, "pollinations.ai");
    const dist = resolve(cwd, "dist/isolated-staging");
    execFileSync(
        resolve(cwd, "node_modules/.bin/vite"),
        ["build", "--mode", "staging", "--outDir", resolve(dist, "client")],
        {
            cwd,
            env: { ...env, VITE_ISOLATED_STAGING: "1" },
            stdio: "inherit",
        },
    );
    appendFileSync(
        resolve(dist, "client/_headers"),
        `
  X-Robots-Tag: noindex, nofollow
  Content-Security-Policy: default-src 'self'; connect-src 'self' ${STAGING_WORKERS.enter} ${STAGING_WORKERS.gen}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' ${STAGING_WORKERS.media} ${STAGING_WORKERS.enter} data: blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; worker-src 'none'
`,
    );
    deploy(dist, {
        name: "website",
        compatibility_date: "2025-11-01",
        assets: {
            directory: "./client",
            not_found_handling: "single-page-application",
        },
    });
} else {
    for (const name of ["enter", "gen"]) deployApi(name);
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
        d1_databases: databases,
        kv_namespaces: [
            { binding: "KV", id: kv },
            // Same convention as Enter staging. Setup holds only read the
            // reserved hold:<domain> and release:<domain> keys.
            ...(name === "enter" ? [{ binding: "SETUP_HOLDS", id: kv }] : []),
        ],
        ...(name === "gen" && {
            services: [
                { binding: "ENTER", service: "enter" },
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
        `export const { dashboardPaths, enterPages } = ${JSON.stringify({ dashboardPaths, enterPages })};`,
    );
    deploy(dist, config);
}

function deploy(dist, config) {
    const path = resolve(dist, "wrangler.isolated-staging.json");
    writeFileSync(
        path,
        JSON.stringify(
            {
                ...config,
                account_id: account,
                // Website and Media are reachable only through service bindings.
                workers_dev: false,
                preview_urls: false,
            },
            null,
            2,
        ),
    );
    execFileSync(
        resolve(root, "node_modules/.bin/wrangler"),
        [
            "deploy",
            "--config",
            path,
            "--profile",
            "myceli-staging-deploy",
            ...(values.publish ? [] : ["--dry-run"]),
        ],
        { cwd: dist, env, stdio: "inherit" },
    );
}
