import {
    type CommunityEndpointRuntime,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { TEXT_SERVICES, type TextModelName } from "@shared/registry/text.ts";
import { fallbackCandidates } from "../fallback.ts";
import type { ModelVariables } from "../middleware/model.ts";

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

/**
 * Count parts only in messages and input items, where model input lives. Tool
 * schemas and response formats are arbitrary JSON with their own `type` keys.
 */
function countRequestParts(
    request: Record<string, unknown>,
    types: string[],
): number {
    return countParts([request.messages, request.input], types);
}

function requestedCompletionTokens(request: Record<string, unknown>): number {
    return Math.max(
        0,
        ...["max_tokens", "max_completion_tokens", "max_output_tokens"].map(
            (key) => (typeof request[key] === "number" ? request[key] : 0),
        ),
    );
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

function requestsGoogleSearch(request: Record<string, unknown>): boolean {
    return (
        Array.isArray(request.tools) && request.tools.some(isGoogleSearchTool)
    );
}

/** Some requests need a different provider for the same public model. */
function supportsProviderOptions(
    definition: ModelDefinition | undefined,
    request: Record<string, unknown>,
): boolean {
    if (
        definition?.supportsCombinedPenalties === false &&
        request.repetition_penalty != null &&
        (request.presence_penalty != null || request.frequency_penalty != null)
    )
        return false;
    return !(
        definition?.supportsExplicitPromptCache === false &&
        (request.prompt_cache_options != null ||
            request.cache_control != null ||
            hasPromptCacheBreakpoint(request.messages ?? request.input))
    );
}

export function textRouteCandidates(
    model: ModelVariables["model"] | undefined,
    request: Record<string, unknown>,
) {
    return fallbackCandidates(model)
        .map((candidate, originalIndex) => {
            const { definition } = candidate;
            // A caller list replaces the configured fallback chain. Substitute
            // the compatible route in place, keeping the caller's order.
            if (
                model?.requested.includes(",") &&
                definition?.fallbacks?.length &&
                !supportsProviderOptions(definition, request)
            ) {
                const id = definition.fallbacks[0] as TextModelName;
                return {
                    ...candidate,
                    id,
                    definition: TEXT_SERVICES[id],
                    originalIndex,
                };
            }
            return { ...candidate, originalIndex };
        })
        .filter(({ definition, originalIndex }) =>
            supportsTextRouteRequest(definition, request, originalIndex === 0),
        );
}

/** Apply route availability after validating the public model contract. */
export function supportsTextRouteRequest(
    definition: ModelDefinition | undefined,
    request: Record<string, unknown>,
    isPrimary: boolean,
): boolean {
    return isPrimary
        ? supportsProviderOptions(definition, request) &&
              (definition?.primarySupportsSearch !== false ||
                  !requestsGoogleSearch(request))
        : supportsTextFallbackRequest(definition, request);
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
    if (definition.search === false && requestsGoogleSearch(request))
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
    const referenceImages = countRequestParts(request, [
        "image_url",
        "input_image",
    ]);
    // OpenRouter Responses and Fireworks-style Chat use other part names.
    const referenceVideos = countRequestParts(request, [
        "video_url",
        "input_video",
    ]);
    const referenceAudios = countRequestParts(request, [
        "input_audio",
        "audio_url",
    ]);
    // Agents hand media to their own base model or code, which decides.
    const agent = communityEndpoint && usesAgentRunToken(communityEndpoint);
    const textOnly = definition.inputModalities?.includes("image") === false;
    if (!agent && referenceImages > 0 && textOnly)
        return "This model does not support image input";
    if (
        !agent &&
        referenceVideos > 0 &&
        definition.inputModalities?.includes("video") === false
    )
        return "This model does not support video input";
    if (
        !agent &&
        referenceAudios > 0 &&
        definition.inputModalities?.includes("audio") === false
    )
        return "This model does not support audio input";
    // Outside OpenRouter, which parses PDFs for any model, PDFs need vision.
    if (
        !agent &&
        textOnly &&
        definition.provider !== "openrouter" &&
        countRequestParts(request, ["file", "input_file"]) > 0
    )
        return "This model does not support PDF or file input; choose a model with image input";
    if (
        definition.maxReferenceImages !== undefined &&
        referenceImages > definition.maxReferenceImages
    )
        return `This model supports at most ${definition.maxReferenceImages} reference images`;
    if (
        definition.maxReferenceVideos !== undefined &&
        referenceVideos > definition.maxReferenceVideos
    )
        return `This model supports at most ${definition.maxReferenceVideos} reference videos`;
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
        definition?.supportsMultipleChoices === false &&
        typeof request.n === "number" &&
        request.n > 1
    )
        return false;
    if (
        definition?.supportsChatVerbosity === false &&
        request.verbosity != null
    )
        return false;
    if (!supportsProviderOptions(definition, request)) return false;
    return textCapabilityError(definition, request) === undefined;
}
