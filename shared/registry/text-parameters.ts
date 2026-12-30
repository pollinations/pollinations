// Reviewed 2026-09-10 against Gen transforms, gateway 639928b0 and provider docs.
// Static /v1/chat/completions metadata, not a request filter or provider defaults.
// Routes choose their own sets: a fallback need not honor its primary's controls.
// https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters.html
// https://openrouter.ai/docs/api-reference/parameters
// https://docs.fireworks.ai/api-reference/post-chatcompletions
// https://deepinfra.com/docs/openai_api
// https://www.alibabacloud.com/help/en/model-studio/qwen-api-reference/
// https://oai.endpoints.kepler.ai.cloud.ovh.net/doc/gpt-oss-20b/openapi.json

const CHAT = ["max_tokens", "max_completion_tokens", "stream"];
const SAMPLING = ["temperature", "top_p"];
const TOOLS = ["tools", "tool_choice"];
const PENALTIES = ["frequency_penalty", "presence_penalty"];
const LOGPROBS = ["logprobs", "top_logprobs"];
const OPENROUTER_REASONING = ["reasoning", "include_reasoning"];
const TOOL_CHAT = [...CHAT, ...TOOLS, "response_format"];
const SAMPLED_CHAT = [...TOOL_CHAT, ...SAMPLING, "stop"];
const EXTENDED_CHAT = [
    ...SAMPLED_CHAT,
    ...PENALTIES,
    ...LOGPROBS,
    "seed",
    "top_k",
];

export const CHAT_PARAMETERS = {
    // Gen intentionally removes GPT sampling. Azure mini has no parallel-tools flag.
    azureGpt: [
        ...TOOL_CHAT,
        "reasoning_effort",
        "parallel_tool_calls",
        "verbosity",
    ],
    azureGptMini: [...TOOL_CHAT, "reasoning_effort", "verbosity"],
    azureGpt54: [
        ...TOOL_CHAT,
        ...LOGPROBS,
        "reasoning_effort",
        "parallel_tool_calls",
        "verbosity",
    ],
    // Chat-to-Responses conversion does not forward top-level verbosity.
    azureResponses: [...TOOL_CHAT, "reasoning_effort", "parallel_tool_calls"],
    // DeepInfra accepts `logprobs` on gpt-oss-20b but returns none. `stop` and
    // `parallel_tool_calls` stay off the list: the earlier OVH route rejected them
    // and they are not verified on DeepInfra.
    deepinfraGptOss: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...PENALTIES,
        "seed",
        "reasoning_effort",
        "logit_bias",
        "n",
    ],
    // Requires audio input or output; cap and mini streaming verified live.
    azureAudio: [...CHAT, "tools", "audio", "modalities"],
    azureGrokReasoning: [
        ...CHAT,
        "reasoning_effort",
        "response_format",
        "tools",
        "parallel_tool_calls",
    ],
    openRouterGrok420: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "seed",
        "parallel_tool_calls",
    ],
    openRouterGrok43: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "seed",
        "parallel_tool_calls",
        "reasoning_effort",
    ],
    // AWS and direct xAI accept logprobs requests but return no probabilities.
    grok47: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...OPENROUTER_REASONING,
        "seed",
        "structured_outputs",
        "reasoning_effort",
    ],
    azureGrok46: [
        ...CHAT,
        ...SAMPLING,
        "seed",
        "reasoning_effort",
        "response_format",
        "tools",
        "parallel_tool_calls",
    ],
    // Haiku 4.5 / Sonnet & Opus 4.6: sampling only without thinking; JSON schema only.
    bedrockClaudeSampling: [...SAMPLED_CHAT, "top_k", "reasoning_effort"],
    bedrockClaudeNoSampling: [...CHAT, ...TOOLS, "reasoning_effort", "stop"],
    // Fable 5.1 and Opus 5.5 reject forced tool choice.
    bedrockClaudeNoForcedTools: [...CHAT, "reasoning_effort", "tools", "stop"],
    openRouterOpus: [
        ...TOOL_CHAT,
        ...OPENROUTER_REASONING,
        "stop",
        "verbosity",
    ],
    gemini25: [...SAMPLED_CHAT, ...OPENROUTER_REASONING, "seed"],
    // The web search route rejects tools: "does not support tool calling".
    gemini25Search: [
        ...CHAT,
        "response_format",
        ...SAMPLING,
        "stop",
        ...OPENROUTER_REASONING,
        "seed",
    ],
    gemini3: [
        ...SAMPLED_CHAT,
        ...OPENROUTER_REASONING,
        "seed",
        "reasoning_effort",
    ],
    gemini3AiStudio: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...OPENROUTER_REASONING,
        "seed",
        "reasoning_effort",
    ],
    // Newer Gemini ignores sampling. The AI Studio routes do not declare stop.
    gemini35: [
        ...TOOL_CHAT,
        ...OPENROUTER_REASONING,
        "seed",
        "reasoning_effort",
        "stop",
    ],
    gemini35AiStudio: [
        ...TOOL_CHAT,
        ...OPENROUTER_REASONING,
        "seed",
        "reasoning_effort",
    ],
    vertexGemini25: [...SAMPLED_CHAT, "seed", "reasoning_effort"],
    vertexGemini3: [...SAMPLED_CHAT, "seed", "reasoning_effort"],
    vertexGemini35: [...TOOL_CHAT, "seed", "reasoning_effort", "stop"],
    vertexGeminiSearch: [...SAMPLED_CHAT, "seed", "reasoning_effort"],
    nova: [...CHAT, ...SAMPLING, ...TOOLS, "stop"],
    mercury: [...TOOL_CHAT, ...OPENROUTER_REASONING, "temperature"],
    mercury3: [
        ...TOOL_CHAT,
        ...OPENROUTER_REASONING,
        "temperature",
        "reasoning_effort",
        "stop",
    ],
    // Azure Llama and Mistral Large 3 answer tools and tool_choice: required.
    azureOpenModels: [
        ...CHAT,
        ...TOOLS,
        ...SAMPLING,
        ...PENALTIES,
        "seed",
        "stop",
    ],
    openRouterCohere: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "seed",
        "top_k",
    ],
    // Azure DeepSeek and Kimi deployments reject unknown fields such as `thinking`.
    azureOpenReasoning: [...SAMPLED_CHAT, "reasoning_effort"],
    // Bedrock Qwen3 Coder rejects stop and has no seed/logprobs controls.
    bedrockQwenCoder: [...TOOL_CHAT, ...SAMPLING],
    // Bedrock and Azure Baseten Kimi fix top_p at 0.95 and reject penalties.
    bedrockKimi: [
        ...TOOL_CHAT,
        "temperature",
        "stop",
        "reasoning_effort",
        "parallel_tool_calls",
    ],
    // Bedrock Ergo accepts temperature only at 1 and top_p only at 0.99.
    bedrockErgo: [
        ...TOOL_CHAT,
        "stop",
        "reasoning_effort",
        "parallel_tool_calls",
    ],
    openRouterMistralSmall32: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        "top_k",
        "min_p",
        "repetition_penalty",
        "seed",
        "logit_bias",
    ],
    deepinfra: [...EXTENDED_CHAT, "n"],
    mistralSmall4: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "seed",
        "reasoning_effort",
    ],
    fireworksReasoning: [
        ...EXTENDED_CHAT,
        "reasoning_effort",
        "parallel_tool_calls",
        "logit_bias",
        "prediction",
    ],
    // Azure's Fireworks deployments and GLM-5.3-Flash answer `prediction` with a 400
    // ("prompt speculation is not supported with --session-aware-prompt-cache").
    fireworksReasoningNoPrediction: [
        ...EXTENDED_CHAT,
        "reasoning_effort",
        "parallel_tool_calls",
        "logit_bias",
    ],
    // Fireworks ignores `parallel_tool_calls: false` on Hy4 Flash and Hy4.1 Flash.
    fireworksHyFlash: [
        ...EXTENDED_CHAT,
        "reasoning_effort",
        "logit_bias",
        "prediction",
    ],
    // Azure Baseten GLM-5.3-Flash accepts logprobs but returns none.
    azureGlmFlash: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        "seed",
        "top_k",
        "reasoning_effort",
        "parallel_tool_calls",
        "logit_bias",
    ],
    // InferencePort Lightning routers: /v1/models lists temperature, stop and
    // max_tokens as the sampling controls, plus tools and JSON mode.
    inferenceportLightning: [...TOOL_CHAT, "temperature", "stop"],
    deepinfraReasoning: [...EXTENDED_CHAT, "reasoning_effort", "n"],
    // DeepInfra's Gemma 4 31B turbo host returns no logprobs (2026-12-24).
    deepinfraGemma431: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        "seed",
        "top_k",
        "reasoning",
        "reasoning_effort",
        "repetition_penalty",
        "n",
    ],
    // DeepInfra's Nemotron routes return no logprobs and ignore logit_bias.
    // Hy4.1 Flash returns no logprobs either.
    deepinfraNemotron: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        "seed",
        "top_k",
        "reasoning_effort",
        "parallel_tool_calls",
        "n",
    ],
    openRouterGemma: [
        ...EXTENDED_CHAT,
        ...OPENROUTER_REASONING,
        "repetition_penalty",
    ],
    sonar: [
        ...CHAT,
        ...SAMPLING,
        "response_format",
        "web_search_options",
        "search_domain_filter",
        "search_recency_filter",
    ],
    // OpenRouter Upstage Solar Mini 4.5 provider capabilities.
    solarMini45: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "parallel_tool_calls",
        "structured_outputs",
    ],
    inkling2: [...TOOL_CHAT, ...SAMPLING, ...OPENROUTER_REASONING],
    // Vercel's list for the Thinking Machines host (2026-12-24), without
    // response_format and structured_outputs: both are accepted but not
    // reliably followed.
    inklingSmall: [
        ...CHAT,
        ...TOOLS,
        "temperature",
        "stop",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // Shared by the Together and DeepInfra FP4 endpoints: neither accepts seed,
    // and only Together lists logprobs.
    openRouterNemotronSuperVl: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...PENALTIES,
        "stop",
        "top_k",
        "min_p",
        "repetition_penalty",
        "logit_bias",
        ...OPENROUTER_REASONING,
    ],
    mimo: [...SAMPLED_CHAT, ...PENALTIES, ...OPENROUTER_REASONING],
    openRouterGlm54: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "structured_outputs",
        "reasoning_effort",
    ],
    llamaScout: [
        ...CHAT,
        ...SAMPLING,
        ...PENALTIES,
        "stop",
        "top_k",
        "seed",
        "repetition_penalty",
    ],
    openRouterMinimax27: [
        "max_tokens",
        "stream",
        ...TOOLS,
        ...SAMPLING,
        "stop",
        "seed",
        ...OPENROUTER_REASONING,
    ],
    openRouterMuseGlimmer: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "top_k",
        "min_p",
        "repetition_penalty",
        "reasoning_effort",
        "logit_bias",
    ],
    // Probed on DeepInfra and Vercel's Alibaba route (2026-12-23).
    deepseekV4Pro: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "seed",
        "structured_outputs",
        "top_k",
    ],
    openRouterKimiMoonshot: [
        ...TOOL_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "stop",
        "structured_outputs",
    ],
    openRouterKimiCoreWeave: [
        ...EXTENDED_CHAT,
        ...OPENROUTER_REASONING,
        "structured_outputs",
    ],
    museSpark: [...CHAT, "temperature", "tools"],
    // Probed on Fireworks (2026-11-03); it rejects OpenRouter's `reasoning`.
    fireworksMuseSparkOpen: [
        ...CHAT,
        ...TOOLS,
        ...SAMPLING,
        "stop",
        ...PENALTIES,
        "top_k",
        "reasoning_effort",
    ],
    // Vercel AI Gateway Kimi K3.1 endpoint parameters (2026-11-03). Moonshot
    // fixes temperature, top_p and penalties and always reasons (low/high/max).
    // https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart
    vercelKimiK31: [
        ...TOOL_CHAT,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "stop",
        "structured_outputs",
    ],
    // Accepts sampling; always reasons with adjustable effort.
    vercelReasoningSampled: [
        ...SAMPLED_CHAT,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "structured_outputs",
    ],
    // OpenRouter endpoint parameters (2026-10-12); Meta is its only endpoint.
    openRouterMuseWonder: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "repetition_penalty",
        "structured_outputs",
        "top_k",
    ],
    vercelGlm54: [
        ...TOOL_CHAT,
        "temperature",
        "stop",
        "structured_outputs",
        ...OPENROUTER_REASONING,
    ],
    // Vercel catalog parameters (2026-10-12): no top_p, top_k, or
    // repetition_penalty. Meta accepts stop but ignores it (2026-12-24).
    vercelMuseWonder: [
        ...TOOL_CHAT,
        "temperature",
        "structured_outputs",
        "reasoning",
        "include_reasoning",
        "reasoning_effort",
    ],
    mistralLarge: [...SAMPLED_CHAT, ...PENALTIES, "seed"],
    mistralLarge4: [...SAMPLED_CHAT, ...PENALTIES, "seed", "reasoning_effort"],
    // Vercel AI Gateway Qwen 4 Max parameters (2026-11-16).
    vercelQwen4Max: [
        ...TOOL_CHAT,
        "temperature",
        "stop",
        "structured_outputs",
        "reasoning",
        "include_reasoning",
        "reasoning_effort",
    ],
    // Tencent's OpenRouter endpoint (2026-12-11): no top_p, penalties, seed
    // or logprobs in supported_parameters. Forced tool_choice isn't supported
    // (only "auto"/"none"), so "tools" is declared alone.
    openRouterHy4: [
        ...CHAT,
        "tools",
        "response_format",
        "structured_outputs",
        "temperature",
        "stop",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    openRouterHy3: [
        ...TOOL_CHAT,
        "structured_outputs",
        "temperature",
        "stop",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // OpenRouter Novita tag for Ling 3.1 Flash (verified 2026-10-05): no
    // response_format, structured outputs or logprobs; reasoning_effort
    // "none" turns thinking off.
    openRouterLing31: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "temperature",
        "top_p",
        "top_k",
        ...PENALTIES,
        "repetition_penalty",
        "stop",
        "seed",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // OpenRouter parameters both Beam 1.0 endpoints we pin (Nebius fp4,
    // CoreWeave nvfp4) accept (2026-12-05); CoreWeave has no logprobs.
    openRouterBeam: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "temperature",
        "top_p",
        "top_k",
        ...PENALTIES,
        "repetition_penalty",
        "stop",
        "seed",
        "response_format",
        "structured_outputs",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // OpenRouter Cloudflare endpoint for DeepSeek V4.1 Flash 1214 (2026-12-14).
    openRouterDeepseekV41Flash1214: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "temperature",
        "top_p",
        "top_k",
        "min_p",
        ...PENALTIES,
        "repetition_penalty",
        "stop",
        "seed",
        "logit_bias",
        "response_format",
        "structured_outputs",
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // DeepInfra's Ling 3.2 Flash, checked live 2026-12-24.
    deepinfraLing32: [
        ...EXTENDED_CHAT,
        "structured_outputs",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
        "n",
    ],
    // OpenRouter's Ling 3.2 Flash list (2026-11-27): no repetition_penalty or
    // reasoning_effort, unlike Ling 3.1.
    openRouterLing32: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "temperature",
        "top_p",
        "top_k",
        ...PENALTIES,
        "stop",
        "seed",
        "response_format",
        "structured_outputs",
        ...OPENROUTER_REASONING,
    ],
    // OpenRouter DeepInfra fp16 tag for Ling 3.0 Flash VL (2026-09-19).
    openRouterLing: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "response_format",
        "structured_outputs",
        "temperature",
        "top_p",
        "top_k",
        "min_p",
        ...PENALTIES,
        "repetition_penalty",
        "logit_bias",
        "stop",
        "seed",
        ...OPENROUTER_REASONING,
    ],
    // Z.AI fp8 endpoint for GLM-5.3 FlashX, through Vercel or OpenRouter.
    openRouterGlmFlashx: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "response_format",
        "temperature",
        "top_p",
        "top_k",
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
    // OpenRouter azure/openai tags (2026-09-12); azure/swedencentral is
    // excluded via provider.ignore so pricing stays fixed. Both tags report
    // max_completion_tokens (not max_tokens) as supported.
    openRouterGpt4oMini: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "response_format",
        "structured_outputs",
        ...SAMPLING,
        "stop",
        ...PENALTIES,
        ...LOGPROBS,
        "seed",
        "logit_bias",
        "prediction",
        "web_search_options",
    ],
    qwenCoderNext: [...EXTENDED_CHAT, "repetition_penalty", "logit_bias"],
    qwen37: [...EXTENDED_CHAT, ...OPENROUTER_REASONING],
    qwen38: [
        ...SAMPLED_CHAT,
        ...PENALTIES,
        ...OPENROUTER_REASONING,
        "top_k",
        "repetition_penalty",
        "seed",
        "reasoning_effort",
    ],
    qwen38Max: [...EXTENDED_CHAT, ...OPENROUTER_REASONING, "reasoning_effort"],
    alibabaQwenReasoning: [
        ...SAMPLED_CHAT,
        "top_k",
        "presence_penalty",
        "repetition_penalty",
        "seed",
        "reasoning_effort",
        "parallel_tool_calls",
    ],
    openRouterQwen37Flash: [
        ...TOOL_CHAT,
        ...SAMPLING,
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "presence_penalty",
        "seed",
    ],
    qwenVl: [...EXTENDED_CHAT],
    // OpenRouter's Step 5 Preview endpoint lists these parameters (2026-10-08).
    step5: [
        ...CHAT,
        ...SAMPLING,
        "tools",
        "stop",
        "frequency_penalty",
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "response_format",
        "structured_outputs",
        "reasoning_effort",
    ],
    // OVH answers `top_logprobs` above 1 with a 400.
    qwenGuard: [...CHAT, ...SAMPLING, "logprobs", "seed"],
    // The System One adapter forwards the native request untouched, so token
    // caps, sampling and tools have no effect; only the SSE wrapper is ours.
    typesafeJev: ["stream"],
    // OpenRouter's Particle AI endpoint (2026-12-30).
    openRouterParticle1: [
        "max_tokens",
        "stream",
        ...TOOLS,
        "temperature",
        "top_p",
        "top_k",
        "min_p",
        ...PENALTIES,
        "repetition_penalty",
        "stop",
        "seed",
        "logit_bias",
        "parallel_tool_calls",
        "response_format",
        "structured_outputs",
        ...LOGPROBS,
        ...OPENROUTER_REASONING,
        "reasoning_effort",
    ],
} satisfies Record<string, string[]>;
