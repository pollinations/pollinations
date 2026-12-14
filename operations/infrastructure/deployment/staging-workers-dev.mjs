import { execFileSync } from "node:child_process";
import {
    appendFileSync,
    copyFileSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseLogLevel } from "@logtape/logtape";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";

// Separate from deploy:staging until the custom domains move. Never deploy
// Vite's original config here: it targets the account containing production.
const { values } = parseArgs({
    options: { publish: { type: "boolean" }, website: { type: "boolean" } },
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

if (values.website) {
    const cwd = resolve(root, "pollinations.ai");
    const dist = resolve(cwd, "dist/workers-dev");
    execFileSync(
        resolve(cwd, "node_modules/.bin/vite"),
        ["build", "--mode", "staging", "--outDir", resolve(dist, "client")],
        { cwd, env: { ...env, STAGING_WORKERS_DEV: "1" }, stdio: "inherit" },
    );
    appendFileSync(
        resolve(dist, "client/_headers"),
        `
  X-Robots-Tag: noindex, nofollow
  Content-Security-Policy: default-src 'self'; connect-src 'self' ${STAGING_WORKERS.enter} ${STAGING_WORKERS.gen}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; worker-src 'none'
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
    const { compatibility_date, compatibility_flags, rules, ratelimits } =
        JSON.parse(readFileSync(resolve(dist, "wrangler.json"), "utf8"));
    const config = {
        name,
        main: "preview.mjs",
        no_bundle: true,
        rules,
        compatibility_date,
        compatibility_flags,
        ratelimits,
        ...(name === "enter" && {
            assets: {
                directory: "../client",
                binding: "DASHBOARD",
                run_worker_first: true,
            },
        }),
        // Manage STAGING_ALLOWED_EMAILS on both preview Workers in Cloudflare.
        // Missing or empty lists deny access. Keep invites across code deploys.
        keep_vars: true,
        vars: {
            ENVIRONMENT: "staging",
            STAGING_ALLOWED_GITHUB_IDS: "",
            LOG_LEVEL: parseLogLevel("warning"),
            LOG_FORMAT: "json",
            BETTER_AUTH_URL: STAGING_WORKERS.enter,
            GEN_BASE_URL: STAGING_WORKERS.gen,
            STRIPE_MODE: "sandbox",
            PREVIEW_SERVICE: name,
        },
        d1_databases: [
            {
                binding: "DB",
                database_name: "staging-pollinations-enter-db",
                database_id: "ca0755e9-72ff-4e05-a42e-3d69d4d224ce",
            },
        ],
        kv_namespaces: [
            { binding: "KV", id: kv },
            // Same convention as Enter staging. Setup holds only read the
            // reserved hold:<domain> and release:<domain> keys.
            ...(name === "enter" ? [{ binding: "SETUP_HOLDS", id: kv }] : []),
        ],
        ...(name === "gen" && {
            services: [{ binding: "ENTER", service: "enter" }],
            durable_objects: {
                bindings: [
                    {
                        name: "COMMUNITY_CATALOG",
                        class_name: "CommunityCatalog",
                    },
                ],
            },
            migrations: [
                { tag: "v1", new_sqlite_classes: ["CommunityCatalog"] },
            ],
        }),
    };
    copyFileSync(
        resolve(import.meta.dirname, "preview.mjs"),
        resolve(dist, "preview.mjs"),
    );
    deploy(dist, config);
}

function deploy(dist, config) {
    const path = resolve(dist, "wrangler.workers-dev.json");
    writeFileSync(
        path,
        JSON.stringify(
            {
                ...config,
                account_id: account,
                // The website is reachable only through the staging gate's service binding.
                workers_dev: config.name !== "website",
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
