const TEXT_ENV_KEYS = [
    "AI_GATEWAY_API_KEY",
    "ANTHROPIC_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_REGION",
    "AWS_SECRET_ACCESS_KEY",
    "AZURE_MYCELI_CLASSIC_EASTUS2_API_KEY",
    "AZURE_MYCELI_PROD_API_KEY",
    "AZURE_MYCELI_PROD_EASTUS_B_API_KEY",
    "AZURE_MYCELI_PROD_POLANDCENTRAL_API_KEY",
    "AZURE_MYCELI_PROD_SWEDEN_API_KEY",
    "D3_KEY",
    "DASHSCOPE_API_KEY",
    "DEEPINFRA_API_KEY",
    "DEEPINFRA_TEAM_API_KEY",
    "FIREWORKS_API_KEY_2",
    "FIREWORKS_NEO_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_CLIENT_EMAIL",
    "GOOGLE_PRIVATE_KEY",
    "GOOGLE_PRIVATE_KEY_ID",
    "GOOGLE_PROJECT_ID",
    "INCEPTION_API_KEY",
    "INFERENCEPORT_API_KEY",
    "KILO_API_KEY",
    "MISTRAL_API_KEY",
    "NOVITA_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OVHCLOUD_API_KEY",
    "PERPLEXITY_API_KEY",
    "PORTKEY_GATEWAY_URL",
    "XAI_API_KEY",
] as const satisfies readonly (keyof CloudflareBindings)[];

type TextEnvironmentKey = (typeof TEXT_ENV_KEYS)[number];
const syncedTextEnvironment: Partial<Record<TextEnvironmentKey, string>> = {};

export function syncTextEnvironment(env: CloudflareBindings): void {
    // Text provider config still reads process.env. In Workers all bindings are
    // stable per deployment, so copying known string bindings before generation
    // is deterministic across concurrent requests in the same isolate.
    for (const key of TEXT_ENV_KEYS) {
        const value = env[key];
        if (typeof value === "string") {
            syncedTextEnvironment[key] = value;
            process.env[key] = value;
        }
    }
}

export function textEnvironmentValue(
    key: TextEnvironmentKey,
): string | undefined {
    return syncedTextEnvironment[key] ?? process.env[key];
}
