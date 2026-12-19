import type { ModelDefinition } from "@shared/registry/registry.ts";
import debug from "debug";
import { findModelByName } from "./availableModels.js";
import { sanitizeCohereResponse } from "./cohereCommandAPlus.js";
import {
    communityEndpointFetch,
    limitCommunityBody,
} from "./communityEndpoint.js";
import {
    genericOpenAIClient,
    withMistralThinking,
} from "./genericOpenAIClient.js";
import { openRouterSonarSources } from "./openRouterSonar.js";
import { callChatViaResponses } from "./responses/chatClient.js";
import { callSystemOne } from "./systemOneClient.js";
import { normalizeOptions } from "./textGenerationUtils.js";
import { generateHeaders } from "./transforms/headerGenerator.js";
import { imageUrlToBase64Transform } from "./transforms/imageUrlToBase64Transform.js";
import { processParameters } from "./transforms/parameterProcessor.js";
import { pdfFileParts } from "./transforms/pdfFileParts.js";
import type {
    ChatCompletion,
    ChatMessage,
    OpenAIClientConfig,
    ToolCall,
    TransformOptions,
    TransformResult,
} from "./types.js";
import { resolveModelConfig } from "./utils/modelResolver.js";
import { callVercelSearch } from "./vercelSearch.ts";

export const log = debug("pollinations:portkey");

// Portkey applies this millisecond deadline per attempt until provider response
// headers arrive, so a silent provider returns a 408 before Cloudflare's ~300s
// proxy read timeout cuts the connection. That 408 falls back like any other
// failure, and each fallback attempt gets its own deadline. Portkey's own
// retries stay disabled: a failed attempt goes to the next model, not again.
const PORTKEY_REQUEST_TIMEOUT_MS = 290_000;

function buildEndpoint(gatewayUrl: unknown): string {
    const base =
        typeof gatewayUrl === "string" && gatewayUrl
            ? gatewayUrl
            : process.env.PORTKEY_GATEWAY_URL || "https://portkey.myceli.ai";
    return `${base.replace(/\/+$/, "")}/v1/chat/completions`;
}

// Only Vertex reads Gemini's tool-call signatures. Strict providers such as
// Mistral and Fireworks reject the extra field when a conversation that
// started on Gemini continues on another model.
function withoutThoughtSignatures(messages: ChatMessage[]): ChatMessage[] {
    return messages.map((message) => {
        if (!Array.isArray(message.tool_calls)) return message;
        return {
            ...message,
            tool_calls: (message.tool_calls as ToolCall[]).map((call) => {
                if (call?.function?.thought_signature === undefined)
                    return call;
                const { thought_signature: _signature, ...fn } = call.function;
                return { ...call, function: fn };
            }),
        };
    });
}

// Clients send back the reasoning of earlier turns. Mistral's and
// InferencePort's strict message schemas reject those fields.
function withoutReasoningHistory(messages: ChatMessage[]): ChatMessage[] {
    return messages.map(
        ({
            reasoning: _reasoning,
            reasoning_content: _reasoningContent,
            reasoning_details: _reasoningDetails,
            ...message
        }) => message,
    );
}

export async function generateTextPortkey(
    messages: ChatMessage[],
    options: TransformOptions = {},
    portkeyFetcher?: OpenAIClientConfig["fetcher"],
): Promise<ChatCompletion> {
    let state: TransformResult = {
        messages,
        options: normalizeOptions(options),
    };
    const modelDef = state.options.model
        ? findModelByName(state.options.model)
        : null;

    if (modelDef?.transform) {
        // Transforms return the complete intended options (a copy of the
        // input with mutations applied), so replace state wholesale — a
        // spread-merge here would resurrect keys the transform deleted
        // (e.g. reasoning_effort:"none" stripped for mandatory-reasoning
        // models, which then 400 upstream).
        state = await modelDef.transform(messages, state.options);
    }

    // `voice` is a GET /text shortcut: the audio models' transform has already
    // folded it into `audio.voice`, and no provider reads it at the top level.
    delete state.options.voice;

    if (state.options.model) {
        state = await resolveModelConfig(state.messages, state.options);
        const config = state.options.modelConfig;
        let history = state.messages;
        if (config?.provider !== "vertex-ai")
            history = withoutThoughtSignatures(history);
        if (config?.useMistralChatFormat === true)
            history = withMistralThinking(history);
        if (config?.supportsReasoningHistory === false)
            history = withoutReasoningHistory(history);
        state = { ...state, messages: history };
        // TypeSafe has its own wire format and does not use Portkey transforms.
        if (modelDef?.useSystemOneApi) {
            return callSystemOne(state.messages, state.options);
        }
        state = await generateHeaders(state.messages, state.options);
        state = await imageUrlToBase64Transform(state.messages, state.options);
        state = pdfFileParts(state.messages, state.options);
        state = await processParameters(state.messages, state.options);
    }

    const directEndpoint = state.options.modelConfig?.directEndpoint;
    // Read before the delete below: the endpoint thunk runs after it.
    const portkeyGatewayUrl = state.options.portkeyGatewayUrl;
    const additionalHeaders = (state.options.additionalHeaders || {}) as Record<
        string,
        string
    >;
    const responsesFetcher = state.options.responsesFetcher;
    const definition = state.options.modelDef as ModelDefinition | undefined;
    const stream = state.options.stream === true;
    const communityFetcher =
        definition?.provider === "community"
            ? limitCommunityBody(communityEndpointFetch, stream)
            : undefined;
    const requestConfig =
        typeof directEndpoint === "string"
            ? {
                  endpoint: directEndpoint,
                  additionalHeaders,
                  fetcher: communityFetcher,
              }
            : {
                  endpoint: () => buildEndpoint(portkeyGatewayUrl),
                  additionalHeaders: {
                      "x-portkey-request-timeout": String(
                          PORTKEY_REQUEST_TIMEOUT_MS,
                      ),
                      ...additionalHeaders,
                  },
                  fetcher: portkeyFetcher,
              };

    delete state.options.additionalHeaders;
    delete state.options.portkeyGatewayUrl;

    // Models marked for Responses use their declared direct Responses target;
    // the adapter keeps the public Chat Completions contract stateless.
    const communityResponsesEndpoint =
        !modelDef &&
        typeof state.options.modelConfig?.responsesEndpoint === "string";
    if (modelDef?.useResponsesApi || communityResponsesEndpoint) {
        return await callChatViaResponses(
            state.messages,
            state.options,
            // Only managed agents set this fetcher; their output is publisher code.
            responsesFetcher
                ? limitCommunityBody(responsesFetcher, stream)
                : communityFetcher,
        );
    }

    // This internal transport belongs only to the Responses adapter.
    delete state.options.responsesFetcher;

    if (modelDef?.useVercelSearchFormatting)
        return callVercelSearch(state.messages, state.options, requestConfig);

    const completion = await genericOpenAIClient(
        state.messages,
        state.options,
        requestConfig,
    );
    if (modelDef?.name === "perplexity/sonar:openrouter:perplexity")
        return openRouterSonarSources(completion);
    return modelDef?.name === "cohere/command-a-plus"
        ? sanitizeCohereResponse(completion)
        : completion;
}
