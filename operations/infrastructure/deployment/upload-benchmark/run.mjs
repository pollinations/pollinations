import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getPlatformProxy } from "wrangler";
import { STAGING_WORKERS } from "../../../../shared/public-urls.ts";
import {
    account,
    databases,
    isolatedConfig,
    stagingKv,
    stagingTextBucket,
} from "../staging-workers.mjs";
import { runUploads } from "./workloads.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const dry = process.argv.includes("--dry-run");
const name =
    "audio-bench-" +
    (process.env.GITHUB_RUN_ID || "local") +
    "-" +
    (process.env.GITHUB_RUN_ATTEMPT || "1");
const key = process.env.STAGING_AUDIO_BENCHMARK_KEY;
const actor = process.env.GITHUB_ACTOR_ID;
if (!dry) {
    assert.match(
        name,
        /^audio-bench-\d+-\d+$/,
        "Hosted runs use GitHub's protected staging job",
    );
    assert.match(actor ?? "", /^\d+$/);
    assert.ok(
        key?.startsWith("sk_"),
        "Supply an existing invited staging key scoped to elevenlabs/scribe-v2",
    );
    const r = await fetch(`${STAGING_WORKERS.gen}/account/key`, {
        headers: { authorization: `Bearer ${key}` },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(r.status, 200, "Staging admission failed");
    const info = await r.json();
    assert.ok(info.valid && info.userId);
    assert.deepEqual(info.permissions?.models, ["elevenlabs/scribe-v2"]);
}

const { PATH, HOME, TMPDIR } = process.env;
execFileSync("npm", ["run", "build:staging"], {
    cwd: join(root, "gen.pollinations.ai"),
    env: {
        PATH,
        HOME,
        TMPDIR,
        CI: "true",
        WRANGLER_WRITE_LOGS: "false",
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    },
    stdio: "inherit",
});
const dist = join(root, "gen.pollinations.ai/dist/pollinations_gen");
const built = JSON.parse(readFileSync(join(dist, "wrangler.json")));
const temp = mkdtempSync(join(dist, "upload-benchmark-"));
const env = {
    ...process.env,
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
};
delete env.STAGING_AUDIO_BENCHMARK_KEY;
const put = (path, config) => {
    writeFileSync(path, JSON.stringify(isolatedConfig(config)));
    return path;
};
const gen = put(join(dist, "wrangler.upload-benchmark.json"), {
    name,
    main: "upload-benchmark.mjs",
    no_bundle: true,
    rules: built.rules,
    compatibility_date: built.compatibility_date,
    compatibility_flags: built.compatibility_flags,
    observability: { enabled: true },
    d1_databases: databases(dist),
    kv_namespaces: [{ binding: "KV", id: stagingKv }],
    r2_buckets: [{ binding: "TEXT_BUCKET", bucket_name: stagingTextBucket }],
    ratelimits: built.ratelimits,
    durable_objects: {
        bindings: [
            {
                name: "GENERATION_COORDINATOR",
                class_name: "GenerationCoordinatorV2",
            },
        ],
    },
    migrations: [
        { tag: "v1", new_sqlite_classes: ["GenerationCoordinatorV2"] },
    ],
    services: [{ binding: "SINK", service: `${name}-sink` }],
    vars: {
        ENVIRONMENT: "staging",
        BETTER_AUTH_URL: STAGING_WORKERS.enter,
        STAGING_ALLOWED_GITHUB_IDS: actor ?? "",
        ELEVENLABS_API_KEY: "synthetic-sink-only",
    },
});
copyFileSync(
    join(import.meta.dirname, "gen.mjs"),
    join(dist, "upload-benchmark.mjs"),
);
const sink = put(join(temp, "sink.json"), {
    name: `${name}-sink`,
    main: join(import.meta.dirname, "sink.mjs"),
    compatibility_date: built.compatibility_date,
    compatibility_flags: ["nodejs_compat"],
    observability: { enabled: true },
});
const proxy = put(join(temp, "proxy.json"), {
    name: "audio-benchmark-client",
    compatibility_date: built.compatibility_date,
    services: [{ binding: "GEN", service: name, remote: true }],
});
const cli = (config, args) =>
    execFileSync(
        join(root, "node_modules/.bin/wrangler"),
        [...args, "--config", config],
        { cwd: dirname(config), env, stdio: "inherit" },
    );

const deployed = [];
try {
    for (const config of [sink, gen]) {
        cli(config, ["deploy", ...(dry ? ["--dry-run"] : [])]);
        if (!dry) deployed.push(JSON.parse(readFileSync(config)).name);
    }
    if (!dry) {
        const client = await getPlatformProxy({
            configPath: proxy,
            remoteBindings: true,
            persist: false,
            envFiles: [],
        });
        try {
            await runUploads(client.env.GEN, key);
        } finally {
            await client.dispose();
        }
    }
} finally {
    let cleanupFailed = false;
    for (const worker of deployed.reverse()) {
        try {
            const response = await fetch(
                `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}`,
                {
                    method: "DELETE",
                    redirect: "error",
                    headers: {
                        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                    },
                },
            );
            assert.ok(
                response.ok,
                `Could not delete ${worker}: ${response.status}`,
            );
        } catch {
            cleanupFailed = true;
        }
    }
    rmSync(temp, { recursive: true, force: true });
    if (cleanupFailed) {
        console.error("Private benchmark Worker cleanup failed", name);
        process.exitCode = 1;
    }
}
