import { UPSTREAM_REQUEST_ID_HEADER, UpstreamError } from "@shared/error.ts";
import type { EmbeddingServiceId } from "@shared/registry/embeddings.ts";
import type { ModelDefinition, Usage } from "@shared/registry/registry.ts";
import { buildUsageHeaders } from "@shared/registry/usage-headers.ts";
import {
    callCohereAzureEmbed,
    callCohereAzureImageEmbed,
    callCohereAzureNativeEmbed,
    extractCohereAzureUsage,
} from "./cohereAzure.ts";
import { callCohereBedrockEmbed } from "./cohereBedrock.ts";
import { callCohereGatewayEmbed } from "./cohereGateway.ts";
import { callHostedEmbed, extractHostedUsage } from "./hosted.ts";
import {
    applyGeminiTaskInstruction,
    badRequest,
    type CohereImageInput,
    inputToCohereImage,
    inputToGeminiParts,
    inputToText,
    normalizeInputs,
} from "./input.ts";
import { callOpenAIEmbed, extractOpenAIUsage } from "./openai.ts";
import type { ContentPart, EmbeddingRequest } from "./types.ts";
import {
    callGeminiEmbed,
    extractModalityUsage,
    syncGoogleEnvironment,
} from "./vertex.ts";

type EmbeddingData = {
    object: "embedding";
    embedding: number[] | string;
    index: number;
};

// Provider-facing model IDs (what the upstream APIs expect), keyed by
// registry model name. The registry only carries public names and pricing.
const EMBEDDING_PROVIDER_MODEL_IDS: Record<EmbeddingServiceId, string> = {
    "google/gemini-embedding-2": "gemini-embedding-2",
    "openai/text-embedding-3-small": "text-embedding-3-small",
    "openai/text-embedding-3-small:openai": "text-embedding-3-small",
    "openai/text-embedding-3-large": "text-embedding-3-large",
    "openai/text-embedding-3-large:openai": "text-embedding-3-large",
    "cohere/embed-v4.0": "embed-v-4-0",
    "cohere/embed-v5.0-fast": "Cohere-Embed-V5-Fast",
    "cohere/embed-v5.0-fast:vercel": "cohere/embed-v5.0-fast",
    "cohere/embed-v5.0-fast:openrouter": "cohere/embed-5-fast",
    "cohere/embed-v5.0-pro": "Cohere-Embed-V5-Pro",
    "cohere/embed-v5.0-pro:vercel": "cohere/embed-v5.0-pro",
    "cohere/embed-v5.0-pro:openrouter": "cohere/embed-5-pro",
    "cohere/embed-v4.0:aws": "global.cohere.embed-v4:0",
    "qwen/qwen3-embedding-8b": "Qwen/Qwen3-Embedding-8B",
    "qwen/qwen3-embedding-8b:fireworks":
        "accounts/fireworks/models/qwen3-embedding-8b",
};

export function getEmbeddingProviderModelId(modelName: string): string {
    const modelId =
        EMBEDDING_PROVIDER_MODEL_IDS[modelName as EmbeddingServiceId];
    if (!modelId) {
        throw new Error(
            `No provider model ID configured for embedding model: ${modelName}`,
        );
    }
    return modelId;
}

const EMBED_5_DIMENSIONS = {
    max: 2048,
    allowed: [256, 512, 768, 1024, 1536, 2048],
};

const EMBEDDING_DIMENSIONS: Record<
    EmbeddingServiceId,
    { max: number; allowed?: readonly number[] }
> = {
    "google/gemini-embedding-2": { max: 3072 },
    "openai/text-embedding-3-small": { max: 1536 },
    "openai/text-embedding-3-small:openai": { max: 1536 },
    "openai/text-embedding-3-large": { max: 3072 },
    "openai/text-embedding-3-large:openai": { max: 3072 },
    "cohere/embed-v4.0": { max: 1536, allowed: [256, 512, 1024, 1536] },
    "cohere/embed-v5.0-fast": EMBED_5_DIMENSIONS,
    "cohere/embed-v5.0-fast:vercel": EMBED_5_DIMENSIONS,
    "cohere/embed-v5.0-fast:openrouter": EMBED_5_DIMENSIONS,
    "cohere/embed-v5.0-pro": EMBED_5_DIMENSIONS,
    "cohere/embed-v5.0-pro:vercel": EMBED_5_DIMENSIONS,
    "cohere/embed-v5.0-pro:openrouter": EMBED_5_DIMENSIONS,
    "cohere/embed-v4.0:aws": {
        max: 1536,
        allowed: [256, 512, 1024, 1536],
    },
    "qwen/qwen3-embedding-8b": { max: 4096 },
    "qwen/qwen3-embedding-8b:fireworks": { max: 4096 },
};

export async function generateEmbeddings(
    env: CloudflareBindings,
    request: EmbeddingRequest,
    serviceDef: ModelDefinition,
    responseModel: string = request.model,
): Promise<Response> {
    if (serviceDef.provider === "google") {
        return await generateGeminiEmbeddings(env, request, responseModel);
    }

    if (
        serviceDef.provider === "openai" ||
        (serviceDef.provider === "azure" &&
            (responseModel === "openai/text-embedding-3-small" ||
                responseModel === "openai/text-embedding-3-large"))
    ) {
        return await generateOpenAIEmbeddings(
            env,
            request,
            responseModel,
            serviceDef.provider,
        );
    }
    if (
        serviceDef.provider === "azure" ||
        serviceDef.provider === "aws" ||
        serviceDef.provider === "vercel" ||
        serviceDef.provider === "openrouter"
    ) {
        return await generateCohereEmbeddings(
            env,
            request,
            responseModel,
            serviceDef.provider,
        );
    }

    if (
        serviceDef.provider === "fireworks" ||
        serviceDef.provider === "deepinfra"
    ) {
        return await generateHostedEmbeddings(
            env,
            request,
            responseModel,
            serviceDef.provider,
        );
    }

    throw new Error(`Unsupported embeddings provider: ${serviceDef.provider}`);
}

async function generateCohereEmbeddings(
    env: CloudflareBindings,
    request: EmbeddingRequest,
    responseModel: string,
    provider: "azure" | "aws" | "vercel" | "openrouter",
): Promise<Response> {
    validateDimensions(request.dimensions, responseModel);
    if (request.task_type) {
        badRequest("task_type is only supported by Gemini embedding models");
    }

    const inputs = normalizeInputs(request.input);
    // ContentPart[] is one aggregate embedding; only string[] is batched.
    const imageInput =
        inputs.length === 1
            ? await cohereImageOnce(request.input, inputs[0])
            : undefined;

    if (responseModel.startsWith("cohere/embed-v5.0-")) {
        const input = imageInput ?? inputs.map(inputToText);
        const result =
            provider === "vercel" || provider === "openrouter"
                ? await callCohereGatewayEmbed(
                      env,
                      provider,
                      request.model,
                      input,
                      request.dimensions,
                      request.input_type,
                  )
                : await callCohereAzureNativeEmbed(
                      env,
                      request.model,
                      input,
                      request.dimensions,
                      request.input_type,
                  );
        return embeddingsResponse(
            responseModel,
            toEmbeddingData(result.vectors, request.encoding_format),
            result.usage,
            result.requestId,
        );
    }

    if (imageInput) {
        const result =
            provider === "aws"
                ? await callCohereBedrockEmbed(
                      env,
                      request.model,
                      imageInput,
                      request.dimensions,
                      request.input_type,
                  )
                : await callCohereAzureImageEmbed(
                      env,
                      request.model,
                      [imageInput],
                      request.dimensions,
                      request.input_type,
                  );
        return cohereEmbeddingsResponse(
            result,
            request,
            responseModel,
            "image",
        );
    }

    const textInputs = inputs.map(inputToText);

    if (textInputs.length === 0) {
        return embeddingsResponse(responseModel, [], { promptTextTokens: 0 });
    }

    const result =
        provider === "aws"
            ? await callCohereBedrockEmbed(
                  env,
                  request.model,
                  textInputs,
                  request.dimensions,
                  request.input_type,
              )
            : await callCohereAzureEmbed(
                  env,
                  request.model,
                  textInputs,
                  request.dimensions,
                  request.input_type,
              );
    return cohereEmbeddingsResponse(result, request, responseModel, "text");
}

// Fallback attempts share the caller's input object, so a remote image is
// downloaded once per request instead of once per route.
const cohereImages = new WeakMap<
    object,
    Promise<CohereImageInput | undefined>
>();

function cohereImageOnce(
    requestInput: EmbeddingRequest["input"],
    input: string | ContentPart[],
): Promise<CohereImageInput | undefined> {
    if (typeof requestInput !== "object") return inputToCohereImage(input);
    let image = cohereImages.get(requestInput);
    if (!image) {
        image = inputToCohereImage(input);
        cohereImages.set(requestInput, image);
    }
    return image;
}

async function generateHostedEmbeddings(
    env: CloudflareBindings,
    request: EmbeddingRequest,
    responseModel: string,
    provider: "fireworks" | "deepinfra",
): Promise<Response> {
    validateDimensions(request.dimensions, responseModel);
    if (request.task_type) {
        badRequest("task_type is only supported by Gemini embedding models");
    }
    rejectUnsupportedInputType(request);

    const inputs = normalizeInputs(request.input);
    const textInputs = inputs.map(inputToText);

    if (textInputs.length === 0) {
        return embeddingsResponse(responseModel, [], { promptTextTokens: 0 });
    }

    const result = await callHostedEmbed(
        env,
        provider,
        request.model,
        textInputs,
        request.dimensions,
    );
    const usage = extractHostedUsage(result);

    const data = toEmbeddingData(result.data, request.encoding_format);

    return embeddingsResponse(responseModel, data, usage);
}

async function generateGeminiEmbeddings(
    env: CloudflareBindings,
    request: EmbeddingRequest,
    responseModel: string,
): Promise<Response> {
    validateDimensions(request.dimensions, responseModel);
    rejectUnsupportedInputType(request);
    syncGoogleEnvironment(env);
    const inputs = normalizeInputs(request.input);
    const aggregatedUsage: Usage = {};

    // Prepare and validate every batch item before dispatching paid upstream calls.
    const preparedParts = await Promise.all(
        inputs.map(async (singleInput) =>
            applyGeminiTaskInstruction(
                await inputToGeminiParts(singleInput),
                request.task_type,
            ),
        ),
    );

    const settled = await Promise.allSettled(
        preparedParts.map(async (parts, index) => {
            const result = await callGeminiEmbed(
                request.model,
                parts,
                request.dimensions,
            );
            const usage = extractModalityUsage(result);

            addUsage(aggregatedUsage, usage);

            return {
                object: "embedding" as const,
                embedding: encodeEmbedding(
                    result.embedding.values,
                    request.encoding_format,
                ),
                index,
            };
        }),
    );

    const firstRejection = settled.find(
        (entry): entry is PromiseRejectedResult => entry.status === "rejected",
    );
    if (firstRejection) {
        const err = firstRejection.reason;
        if (Object.keys(aggregatedUsage).length > 0) {
            if (err instanceof UpstreamError) {
                throw new UpstreamError(err.status, {
                    message: err.message,
                    requestUrl: err.requestUrl,
                    requestBody: err.requestBody,
                    upstreamStatus: err.upstreamStatus,
                    responseBody: err.responseBody,
                    upstreamHeaders: err.upstreamHeaders,
                    errorCode: err.errorCode,
                    billedUsage: aggregatedUsage,
                });
            }
            throw new UpstreamError(502, {
                message: err instanceof Error ? err.message : String(err),
                billedUsage: aggregatedUsage,
            });
        }
        throw err;
    }

    const data = settled.map(
        (entry) => (entry as PromiseFulfilledResult<EmbeddingData>).value,
    );

    return embeddingsResponse(responseModel, data, aggregatedUsage);
}

async function generateOpenAIEmbeddings(
    env: CloudflareBindings,
    request: EmbeddingRequest,
    responseModel: string,
    provider: "azure" | "openai",
): Promise<Response> {
    validateDimensions(request.dimensions, responseModel);
    if (request.task_type) {
        badRequest("task_type is only supported by Gemini embedding models");
    }
    rejectUnsupportedInputType(request);

    const inputs = normalizeInputs(request.input);
    const textInputs = inputs.map(inputToText);

    if (textInputs.length === 0) {
        return embeddingsResponse(responseModel, [], { promptTextTokens: 0 });
    }

    const result = await callOpenAIEmbed(
        env,
        request.model,
        textInputs,
        request.dimensions,
        provider,
    );
    const usage = extractOpenAIUsage(result);

    const data = toEmbeddingData(result.data, request.encoding_format);

    return embeddingsResponse(
        responseModel,
        data,
        usage,
        result.upstreamRequestId,
    );
}

function validateDimensions(
    dimensions: number | undefined,
    responseModel: string,
) {
    if (!dimensions) return;

    const constraints =
        EMBEDDING_DIMENSIONS[responseModel as EmbeddingServiceId];
    if (!constraints) return;

    if (dimensions > constraints.max) {
        badRequest(
            `${responseModel} supports dimensions up to ${constraints.max}`,
        );
    }

    if (constraints.allowed && !constraints.allowed.includes(dimensions)) {
        badRequest(
            `${responseModel} supports dimensions ${constraints.allowed.join(
                ", ",
            )}`,
        );
    }
}

function rejectUnsupportedInputType(request: EmbeddingRequest) {
    if (request.input_type) {
        badRequest("input_type is only supported by Cohere embedding models");
    }
}

function cohereEmbeddingsResponse(
    result: Awaited<ReturnType<typeof callCohereAzureEmbed>>,
    request: EmbeddingRequest,
    responseModel: string,
    modality: "text" | "image",
): Response {
    const usage = extractCohereAzureUsage(result, modality);
    const data = toEmbeddingData(result.data, request.encoding_format);

    return embeddingsResponse(
        responseModel,
        data,
        usage,
        result.upstreamRequestId,
    );
}

function toEmbeddingData(
    embeddings: { embedding: number[]; index: number }[],
    encodingFormat: EmbeddingRequest["encoding_format"],
): EmbeddingData[] {
    return [...embeddings]
        .sort((a, b) => a.index - b.index)
        .map(({ embedding, index }) => ({
            object: "embedding",
            embedding: encodeEmbedding(embedding, encodingFormat),
            index,
        }));
}

function encodeEmbedding(
    values: number[],
    encodingFormat: EmbeddingRequest["encoding_format"],
): number[] | string {
    if (encodingFormat === "base64") {
        return Buffer.from(new Float32Array(values).buffer).toString("base64");
    }

    return values;
}

function addUsage(target: Usage, usage: Usage) {
    for (const [key, value] of Object.entries(usage) as [
        keyof Usage,
        number,
    ][]) {
        target[key] = (target[key] ?? 0) + value;
    }
}

function embeddingsResponse(
    responseModel: string,
    data: EmbeddingData[],
    usage: Usage,
    upstreamRequestId?: string,
): Response {
    const promptTokens = Object.values(usage).reduce(
        (sum, value) => sum + value,
        0,
    );

    return new Response(
        JSON.stringify({
            object: "list",
            data,
            model: responseModel,
            usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
        }),
        {
            headers: {
                "Content-Type": "application/json",
                ...buildUsageHeaders(responseModel, usage),
                ...(upstreamRequestId
                    ? { [UPSTREAM_REQUEST_ID_HEADER]: upstreamRequestId }
                    : {}),
            },
        },
    );
}
