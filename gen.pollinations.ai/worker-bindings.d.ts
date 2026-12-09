interface CloudflareBindings {
    ASSETS: Fetcher;
    ENTER: Fetcher;
    POLLINATIONS_MCP: Fetcher;
    POLLINATIONS_CODE_MCP?: Fetcher;
    ASK_JEV_MCP: Fetcher;
    FFMPEG_MCP: Fetcher;
    EXA_MCP: Fetcher;
    COMPOSIO_MCP: Fetcher;
    COMPUTER_MCP: Fetcher;
    MACHINES_MCP: Fetcher;
    CALCULATORS_MCP: Fetcher;
    NETWORK_MCP: Fetcher;
    PACKAGES_MCP: Fetcher;
    NEWS_MCP: Fetcher;
    RESEARCH_MCP: Fetcher;
    REPO_MCP: Fetcher;
    VISUALS_MCP: Fetcher;
    PORTKEY?: Fetcher;
    KLEIN_VPC?: Fetcher;
    ZONOS3_VPC?: Fetcher;
    MODERATION_VISION_VPC?: Fetcher;
    MODERATION_DECISION_VPC?: Fetcher;
    BETTER_AUTH_SECRET: string;
    TINYBIRD_INGEST_TOKEN: string;
    ELEVENLABS_API_KEY: string;
    ASSEMBLYAI_API_KEY?: string;
    OVHCLOUD_API_KEY: string;
    PLN_ENTER_TOKEN: string;
    PLN_GPU_TOKEN: string;
    D3_KEY?: string;
    DASHSCOPE_API_KEY: string;
    DEEPINFRA_API_KEY: string;
    DEEPINFRA_TEAM_API_KEY?: string;
    FAL_KEY: string;
    QUIVER_API_KEY?: string;
    INFERENCEPORT_API_KEY?: string;
    STABILITY_API_KEY?: string;
    E2B_API_KEY?: string;
    // Azure sandboxes (src/routes/azure-sandboxes.ts): off without the secret.
    AZURE_SANDBOX_CLIENT_SECRET?: string;
    AZURE_SANDBOX_CLIENT_ID?: string;
    AZURE_SANDBOX_TENANT_ID?: string;
    // The sandbox group's data-plane URL, which names its region.
    AZURE_SANDBOX_GROUP_URL?: string;
    // The disk image every Azure sandbox boots.
    AZURE_SANDBOX_IMAGE?: string;
    KV: KVNamespace;
    MEDIA_LIBRARY_RECEIPTS: Queue<import("./src/media/library-receipts.ts").MediaLibraryReceipt>;
    MEDIA: Service<import("../media.pollinations.ai/src/media-upload.ts").MediaUpload>;
    TEXT_BUCKET: R2Bucket;
    SANDBOX_CAPACITY: DurableObjectNamespace<import("./src/durable-objects/SandboxCapacity.ts").SandboxCapacity>;
    AZURE_PORT_WAKE: DurableObjectNamespace<
        import("./src/durable-objects/AzurePortWake.ts").AzurePortWake
    >;
    GENERATION_COORDINATOR: DurableObjectNamespace<
        import("./src/durable-objects/GenerationCoordinator.ts").GenerationCoordinatorV2
    >;
    GENERATION_COORDINATOR_LEGACY?: DurableObjectNamespace<
        import("./src/durable-objects/GenerationCoordinator.ts").GenerationCoordinator
    >;
    DB: D1Database;
    ENVIRONMENT:
        | "local"
        | "production"
        | "staging"
        | "dev"
        | "test"
        | "development";
    STAGING_ALLOWED_GITHUB_IDS?: string;
    STAGING_ALLOWED_EMAILS?: string;
    LOG_LEVEL?: "trace" | "debug";
    LOG_FORMAT?: "text" | "json";
    TINYBIRD_INGEST_URL: string;
    /** Public origin that runs coordinator jobs; unset runs them in the alarm. */
    GENERATION_EXECUTION_ORIGIN?: string;
    IMAGES?: ImagesBinding;
    PORTKEY_GATEWAY_URL: string;
    AI_GATEWAY_API_KEY?: string;
    KILO_API_KEY?: string;
    ANTHROPIC_API_KEY?: string;
    AWS_ACCESS_KEY_ID: string;
    AWS_SECRET_ACCESS_KEY: string;
    AWS_REGION: string;
    AWS_BEDROCK_ACCESS_KEY_ID?: string;
    AWS_BEDROCK_SECRET_ACCESS_KEY?: string;
    AWS_BEDROCK_REGION?: string;
    BEDROCK_GUARDRAIL_ID?: string;
    BEDROCK_GUARDRAIL_VERSION?: string;
    BEDROCK_SENSITIVE_GUARDRAIL_ID?: string;
    BEDROCK_SENSITIVE_GUARDRAIL_VERSION?: string;
    BEDROCK_SHIELD_INLINE?: "on";
    BEDROCK_SENSITIVE_MESSAGE_CACHE?: "on";
    BASELINE_MODERATION_MODE?: import("../shared/schemas/baseline-safety.ts").BaselineSafetyMode;
    BASELINE_MODERATION_SCOPE?: import("../shared/schemas/baseline-safety.ts").BaselineSafetyScope;
    BASELINE_MODERATION_FAIL_MODE?: import("../shared/schemas/baseline-safety.ts").BaselineSafetyFailMode;
    BASELINE_MODERATION_VISION_URL?: string;
    BASELINE_MODERATION_DECISION_URL?: string;
    BASELINE_MODERATION_DECISION_MODEL?: string;
    BASELINE_MODERATION_DECISION_API_KEY?: string;
    AZURE_MYCELI_PROD_API_KEY: string;
    AZURE_MYCELI_PROD_EASTUS2_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_15_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_15_WESTUS3_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_2_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_25_FLARE_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_25_SUNBURST_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_MINI_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_IMG_MINI_WESTUS3_API_KEY: string;
    AZURE_MYCELI_PROD_POLANDCENTRAL_API_KEY: string;
    AZURE_MYCELI_PROD_SWEDEN_API_KEY: string;
    AZURE_MYCELI_PROD_UAENORTH_API_KEY: string;
    AZURE_MYCELI_PROD_WESTUS3_API_KEY: string;
    AZURE_CONTENT_SAFETY_API_KEY: string;
    AZURE_CONTENT_SAFETY_ENDPOINT: string;
    FIREWORKS_API_KEY: string;
    FIREWORKS_NEO_API_KEY: string;
    GEMINI_API_KEY?: string;
    GOOGLE_CLIENT_EMAIL: string;
    GOOGLE_PRIVATE_KEY: string;
    GOOGLE_PRIVATE_KEY_ID: string;
    GOOGLE_PROJECT_ID: string;
    KLEIN_URL: string;
    MISTRAL_API_KEY: string;
    INCEPTION_API_KEY?: string;
    NOVITA_API_KEY?: string;
    NOVA_REEL_S3_BUCKET: string;
    OPENAI_API_KEY: string;
    BFL_API_KEY?: string;
    OPENROUTER_API_KEY: string;
    PERPLEXITY_API_KEY: string;
    REPLICATE_API_TOKEN: string;
    XAI_API_KEY: string;
    COMMUNITY_CATALOG: DurableObjectNamespace;
    COMMUNITY_MODEL_RATE_LIMITER: DurableObjectNamespace;
    ACTION_RATE_LIMITER?: RateLimit;
    EDGE_RATE_LIMITER?: RateLimit;
    EDGE_IP_RATE_LIMITER?: RateLimit;
    REFUSAL_METRICS?: AnalyticsEngineDataset;
    REFUSAL_SERVICE?: string;
    REPO_SEARCH_RATE_LIMITER?: RateLimit;
    UNKNOWN_SANDBOX_RATE_LIMITER?: RateLimit;
}

declare namespace Cloudflare {
    interface Env extends CloudflareBindings {}
}
