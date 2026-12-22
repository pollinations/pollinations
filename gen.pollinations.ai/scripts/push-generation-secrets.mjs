import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_SECRET_KEYS = [
    "AWS_ACCESS_KEY_ID",
    "AWS_REGION",
    "AWS_SECRET_ACCESS_KEY",
    "AZURE_CONTENT_SAFETY_API_KEY",
    "AZURE_CONTENT_SAFETY_ENDPOINT",
    "AZURE_MYCELI_CLASSIC_EASTUS2_API_KEY",
    "AZURE_MYCELI_PROD_EASTUS2_API_KEY",
    "AZURE_MYCELI_PROD_IMG_15_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_IMG_15_WESTUS3_API_KEY",
    "AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY",
    "AZURE_MYCELI_PROD_IMG_2_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_IMG_25_FLARE_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_IMG_25_SUNBURST_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_IMG_MINI_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_IMG_MINI_WESTUS3_API_KEY",
    "AZURE_MYCELI_PROD_POLANDCENTRAL_API_KEY",
    "AZURE_MYCELI_PROD_API_KEY",
    "AZURE_MYCELI_PROD_EASTUS_B_API_KEY",
    "AZURE_MYCELI_PROD_SWEDEN_API_KEY",
    "AZURE_MYCELI_PROD_UAENORTH_API_KEY",
    "AZURE_MYCELI_PROD_WESTUS3_API_KEY",
    "BETTER_AUTH_SECRET",
    "DASHSCOPE_API_KEY",
    "DEEPINFRA_API_KEY",
    "ELEVENLABS_API_KEY",
    "FAL_KEY",
    "FIREWORKS_API_KEY",
    "FIREWORKS_NEO_API_KEY",
    "GOOGLE_CLIENT_EMAIL",
    "GOOGLE_PRIVATE_KEY",
    "GOOGLE_PRIVATE_KEY_ID",
    "GOOGLE_PROJECT_ID",
    "INFERENCEPORT_API_KEY",
    "SANDFLOW_API_KEY",
    "KLEIN_URL",
    "MISTRAL_API_KEY",
    "NOVA_REEL_S3_BUCKET",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OVHCLOUD_API_KEY",
    "PERPLEXITY_API_KEY",
    "PLN_ENTER_TOKEN",
    "PLN_GPU_TOKEN",
    "PORTKEY_GATEWAY_URL",
    "REPLICATE_API_TOKEN",
    "STABILITY_API_KEY",
    "TINYBIRD_GEN_STATS_READ_TOKEN",
    "TINYBIRD_INGEST_TOKEN",
    "XAI_API_KEY",
];

const OPTIONAL_SECRET_KEYS = [
    "FIREWORKS_API_KEY_2",
    "DEEPINFRA_TEAM_API_KEY",
    "ANTHROPIC_API_KEY",
    "NOVITA_API_KEY",
    "AIRFORCE_API_KEY",
    "AI_GATEWAY_API_KEY",
    "ASSEMBLYAI_API_KEY",
    "AZURE_SANDBOX_CLIENT_SECRET",
    "D3_KEY",
    "E2B_API_KEY",
    "BFL_API_KEY",
    "GEMINI_API_KEY",
    "INCEPTION_API_KEY",
    "KILO_API_KEY",
    "QUIVER_API_KEY",
    "WEFT_SELLER_API_KEY",
];

// Keep the existing upload contract for local development.
const DEPLOY_UNUSED_KEYS = new Set([
    "AIRFORCE_API_KEY",
    "AZURE_CONTENT_SAFETY_API_KEY",
    "AZURE_CONTENT_SAFETY_ENDPOINT",
    "AZURE_MYCELI_PROD_UAENORTH_API_KEY",
    "FIREWORKS_API_KEY",
]);

const [sourcePath, environment] = process.argv.slice(2);

if (!sourcePath || !environment) {
    console.error(
        "Usage: node scripts/push-generation-secrets.mjs <decrypted-json-path> <environment>",
    );
    process.exit(1);
}

const source = JSON.parse(readFileSync(sourcePath, "utf8"));
const filtered = {};
const missing = [];

const skipDeployKey = (key) =>
    (environment !== "production" && key === "PLN_ENTER_TOKEN") ||
    ((environment === "staging" || environment === "production") &&
        DEPLOY_UNUSED_KEYS.has(key)) ||
    (environment === "production" && key === "WEFT_SELLER_API_KEY");

for (const key of REQUIRED_SECRET_KEYS) {
    if (skipDeployKey(key)) continue;
    if (source[key] === undefined) {
        missing.push(key);
    } else {
        filtered[key] = source[key];
    }
}
for (const key of OPTIONAL_SECRET_KEYS) {
    if (skipDeployKey(key)) continue;
    if (source[key] !== undefined) {
        filtered[key] = source[key];
    }
}

if (missing.length > 0) {
    console.error(`Missing required generation secrets: ${missing.join(", ")}`);
    process.exit(1);
}

const omitted = Object.keys(source)
    .filter(
        (key) =>
            !REQUIRED_SECRET_KEYS.includes(key) &&
            !OPTIONAL_SECRET_KEYS.includes(key),
    )
    .sort();
if (omitted.length > 0) {
    console.log(`Skipping non-generation secrets: ${omitted.join(", ")}`);
}

if (environment === "local") {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    const outputPath = join(scriptDir, "..", ".dev.vars");
    const dotenv = Object.entries(filtered)
        .map(([key, value]) => `${key}=${JSON.stringify(String(value))}`)
        .join("\n");
    writeFileSync(outputPath, `${dotenv}\n`, { mode: 0o600 });
    console.log(`Wrote ${outputPath}`);
    process.exit(0);
}

const outputPath = join(
    tmpdir(),
    `pollinations-gen-${environment}-secrets-${process.pid}.json`,
);

try {
    writeFileSync(outputPath, `${JSON.stringify(filtered, null, 2)}\n`, {
        mode: 0o600,
    });
    execFileSync(
        process.execPath,
        [
            fileURLToPath(
                new URL(
                    "../../node_modules/wrangler/bin/wrangler.js",
                    import.meta.url,
                ),
            ),
            "secret",
            "bulk",
            outputPath,
            "--env",
            environment,
        ],
        {
            stdio: "inherit",
        },
    );
} finally {
    rmSync(outputPath, { force: true });
}
