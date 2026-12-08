import {
    type CommunityEndpointRuntime,
    MAX_COMMUNITY_COMPLETION_TOKENS,
    MAX_COMMUNITY_PROMPT_TOKENS,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";

import { requestsAudioOutput } from "./requestUtils.ts";
import { isGoogleSearchTool } from "./transforms/createGeminiToolsTransform.ts";

function forcesToolChoice(toolChoice: unknown): boolean {
    if (toolChoice === "required") return true;
    if (!toolChoice || typeof toolChoice !== "object") return false;

    const choice = toolChoice as { mode?: unknown; type?: unknown };
    return !(
        choice.type === "allowed_tools" &&
        (choice.mode === undefined || choice.mode === "auto")
    );
}

function countParts(value: unknown, types: string[]): number {
    if (Array.isArray(value)) {
        return value.reduce(
            (total, item) => total + countParts(item, types),
            0,
        );
    }
    if (!value || typeof value !== "object") return 0;

    const record = value as Record<string, unknown>;
    if (types.includes(record.type as string)) return 1;
    return Object.values(record).reduce<number>(
        (total, item) => total + countParts(item, types),
        0,
    );
}

function requestedCompletionTokens(request: Record<string, unknown>): number {
    return Math.max(
        0,
        ...["max_tokens", "max_completion_tokens", "max_output_tokens"].map(
            (key) => (typeof request[key] === "number" ? request[key] : 0),
        ),
    );
}

// Media and file payloads are billed by their own units, not as prompt text.
const NON_TEXT_PART_TYPES = new Set([
    "image_url",
    "input_image",
    "input_audio",
    "audio",
    "file",
    "input_file",
    "input_image_url",
]);

/**
 * Conservative prompt-size estimate (text characters / 4) for the community
 * proxy gates: enough to refuse requests whose honest billing the platform
 * would refuse anyway, without over-counting binary attachments.
 */
function estimateRequestPromptTokens(request: Record<string, unknown>): number {
    const sources = Array.isArray(request.messages)
        ? request.messages
        : Array.isArray(request.input)
          ? request.input
          : [];
    return Math.ceil(estimateTextCharacters(sources) / 4);
}

function estimateTextCharacters(value: unknown): number {
    if (typeof value === "string") return value.length;
    if (!value || typeof value !== "object") return 0;
    if (Array.isArray(value))
        return value.reduce(
            (total, item) => total + estimateTextCharacters(item),
            0,
        );
    const record = value as Record<string, unknown>;
    if (
        typeof record.type === "string" &&
        NON_TEXT_PART_TYPES.has(record.type)
    )
        return 0;
    let total = 0;
    for (const [key, item] of Object.entries(record)) {
        if (
            key === "image_url" ||
            key === "input_image" ||
            key === "input_audio" ||
            key === "audio" ||
            key === "file" ||
            key === "input_file" ||
            key === "data"
        )
            continue;
        total += estimateTextCharacters(item);
    }
    return total;
}

function hasToolHistory(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    // Chat messages and Responses input items carry tool history at this level.
    // Do not recurse into user content or function argument JSON.
    return value.some(
        (item) =>
            item &&
            typeof item === "object" &&
            (item.role === "tool" ||
                item.role === "function" ||
                item.type === "function_call" ||
                item.type === "function_call_output" ||
                item.function_call != null ||
                (Array.isArray(item.tool_calls) && item.tool_calls.length > 0)),
    );
}

function hasPromptCacheBreakpoint(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(hasPromptCacheBreakpoint);
    if (!value || typeof value !== "object") return false;
    const item = value as Record<string, unknown>;
    return (
        item.prompt_cache_breakpoint != null ||
        item.cache_control != null ||
        hasPromptCacheBreakpoint(item.content)
    );
}

function requestsStructuredOutput(format: unknown): boolean {
    return (
        !!format &&
        typeof format === "object" &&
        "type" in format &&
        format.type !== "text"
    );
}

function requestsJsonMode(format: unknown): boolean {
    return (
        !!format &&
        typeof format === "object" &&
        "type" in format &&
        format.type === "json_object"
    );
}

/** Validate declared text capabilities before any provider attempt. */
export function textCapabilityError(
    definition: ModelDefinition | undefined,
    request: Record<string, unknown>,
    communityEndpoint?: CommunityEndpointRuntime,
): string | undefined {
    if (!definition) return;
    if (
        requestsAudioOutput(request) &&
        !definition.outputModalities?.includes("audio")
    )
        return "This model does not support audio output";
    if (
        definition.search === false &&
        Array.isArray(request.tools) &&
        request.tools.some(isGoogleSearchTool)
    )
        return "This model does not support web search; choose a model with web_search capability";
    if (
        definition.tools === false &&
        ((Array.isArray(request.tools) && request.tools.length > 0) ||
            (Array.isArray(request.functions) &&
                request.functions.length > 0) ||
            forcesToolChoice(request.tool_choice) ||
            forcesToolChoice(request.function_call) ||
            hasToolHistory(request.messages) ||
            hasToolHistory(request.input))
    )
        return "This model does not support tool calling or tool history";
    const text = request.text as { format?: unknown } | undefined;
    if (
        definition.supportsStructuredOutput === false &&
        (requestsStructuredOutput(request.response_format) ||
            requestsStructuredOutput(text?.format))
    )
        return "This model does not support structured output; use text format";
    if (
        definition.supportsJsonMode === false &&
        (requestsJsonMode(request.response_format) ||
            requestsJsonMode(text?.format))
    )
        return "This model does not support JSON mode; use a json_schema response format";
    if (
        definition.maxCompletionTokens !== undefined &&
        requestedCompletionTokens(request) > definition.maxCompletionTokens
    )
        return `This model supports at most ${definition.maxCompletionTokens} output tokens`;
    // Billing never charges a proxy-reported usage claim past its ceilings
    // (the implausible-usage guard in middleware/track.ts zeroes such
    // charges), so a community request that could legitimately generate
    // that much work would be delivered for free while the publisher pays
    // for it. Refuse those requests up front. Agents report usage through
    // their own runtime path and are exempt.
    if (communityEndpoint?.type === "proxy" && !usesAgentRunToken(communityEndpoint)) {
        const billableCompletionTokens = Math.min(
            definition.maxCompletionTokens ?? Number.POSITIVE_INFINITY,
            MAX_COMMUNITY_COMPLETION_TOKENS,
        );
        if (requestedCompletionTokens(request) > billableCompletionTokens)
            return `Community text models serve at most ${MAX_COMMUNITY_COMPLETION_TOKENS} output tokens per request`;
        if (estimateRequestPromptTokens(request) > MAX_COMMUNITY_PROMPT_TOKENS)
            return `Community text models accept at most ${MAX_COMMUNITY_PROMPT_TOKENS} prompt tokens per request`;
    }
    const referenceImages = countParts(request, ["image_url", "input_image"]);
    // Agents hand images to their own base model or code, which decides.
    const agent = communityEndpoint && usesAgentRunToken(communityEndpoint);
    const textOnly = definition.inputModalities?.includes("image") === false;
    if (!agent && referenceImages > 0 && textOnly)
        return "This model does not support image input";
    // Outside OpenRouter, which parses PDFs for any model, PDFs need vision.
    if (
        !agent &&
        textOnly &&
        definition.provider !== "openrouter" &&
        countParts(request, ["file", "input_file"]) > 0
    )
        return "This model does not support PDF or file input; choose a model with image input";
    if (
        definition.maxReferenceImages !== undefined &&
        referenceImages > definition.maxReferenceImages
    )
        return `This model supports at most ${definition.maxReferenceImages} reference images`;
}

/** Whether a fallback route can honor this text request's public contract. */
export function supportsTextFallbackRequest(
    definition: ModelDefinition | undefined,
    request: Record<string, unknown>,
): boolean {
    // Azure chat audio has voices that the direct OpenAI fallback cannot serve.
    const audio = request.audio as { voice?: string } | undefined;
    const voice = audio?.voice ?? request.voice;
    if (
        typeof voice === "string" &&
        definition?.voices &&
        !definition.voices.includes(voice)
    )
        return false;
    const include = request.include;
    if (
        definition?.supportsLogprobs === false &&
        (request.logprobs === true ||
            request.top_logprobs != null ||
            (Array.isArray(include) &&
                include.includes("message.output_text.logprobs")))
    )
        return false;
    if (
        definition?.supportsChatVerbosity === false &&
        request.verbosity != null
    )
        return false;
    if (
        definition?.supportsExplicitPromptCache === false &&
        (request.prompt_cache_options != null ||
            hasPromptCacheBreakpoint(request.messages ?? request.input))
    )
        return false;
    return textCapabilityError(definition, request) === undefined;
}
