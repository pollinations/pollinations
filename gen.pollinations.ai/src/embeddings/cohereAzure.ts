import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { EMBEDDING_UPSTREAM_TIMEOUT_MS } from "./limits.ts";
import type { OpenAIEmbeddingResponse } from "./openai.ts";

// This Cohere deployment exposes image embeddings only on this Azure preview
// contract; the 2025-04-01 image route returns 404.
const COHERE_AZURE_IMAGE_ENDPOINT =
    "/models/images/embeddings?api-version=2024-05-01-preview";

type CohereAzureInputType = "document" | "query";

type CohereAzureEmbeddingRequest = {
    model: string;
    input: string[];
    input_type: CohereAzureInputType;
    dimensions?: number;
};

type CohereAzureImageEmbeddingRequest = {
    model: string;
    input: { image: string; text?: string }[];
    input_type: CohereAzureInputType;
    dimensions?: number;
};

export async function callCohereAzureEmbed(
    env: CloudflareBindings,
    modelId: string,
    input: string[],
    dimensions?: number,
    inputType: CohereAzureEmbeddingRequest["input_type"] = "document",
): Promise<OpenAIEmbeddingResponse> {
    const body: CohereAzureEmbeddingRequest = {
        model: modelId,
        input,
        input_type: inputType,
        ...(dimensions ? { dimensions } : {}),
    };

    return callCohereAzure(env, "/openai/v1/embeddings", body);
}

export async function callCohereAzureImageEmbed(
    env: CloudflareBindings,
    modelId: string,
    input: CohereAzureImageEmbeddingRequest["input"],
    dimensions?: number,
    inputType: CohereAzureInputType = "document",
): Promise<OpenAIEmbeddingResponse> {
    const body: CohereAzureImageEmbeddingRequest = {
        model: modelId,
        input,
        input_type: inputType,
        ...(dimensions ? { dimensions } : {}),
    };

    return callCohereAzure(env, COHERE_AZURE_IMAGE_ENDPOINT, body);
}

async function callCohereAzure(
    env: CloudflareBindings,
    path: string,
    body: CohereAzureEmbeddingRequest | CohereAzureImageEmbeddingRequest,
): Promise<OpenAIEmbeddingResponse> {
    const endpoint = `https://myceli-prod-eastus.cognitiveservices.azure.com${path}`;
    const apiKey = env.AZURE_MYCELI_PROD_API_KEY;
    if (!apiKey) {
        throw new Error("AZURE_MYCELI_PROD_API_KEY is not configured");
    }

    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "api-key": apiKey,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(EMBEDDING_UPSTREAM_TIMEOUT_MS),
    }).catch((cause: unknown) => {
        throw new UpstreamError(502, {
            message: "Cohere Azure request failed",
            requestUrl: new URL(endpoint),
            cause,
        });
    });

    await ensureUpstreamOk(response, endpoint);
    return response.json() as Promise<OpenAIEmbeddingResponse>;
}

export function extractCohereAzureUsage(
    response: OpenAIEmbeddingResponse,
    modality: "text" | "image" = "text",
): Usage {
    const promptTokens = response.usage?.prompt_tokens;

    if (
        typeof promptTokens !== "number" ||
        !Number.isSafeInteger(promptTokens) ||
        promptTokens < 0
    ) {
        throw new UpstreamError(502, {
            message:
                "Cohere Azure embedding response is missing valid prompt_tokens",
        });
    }

    // Azure reports one aggregate count for image requests, including any
    // accompanying text, so the complete request is billed at the image rate.
    return modality === "image"
        ? { promptImageTokens: promptTokens }
        : { promptTextTokens: promptTokens };
}
