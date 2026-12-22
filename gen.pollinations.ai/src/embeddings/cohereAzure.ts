import {
    ensureUpstreamOk,
    UpstreamError,
    upstreamRequestId,
} from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { z } from "zod";
import type { OpenAIEmbeddingResponse } from "./openai.ts";

// This Cohere deployment exposes image embeddings only on this Azure preview
// contract; the 2025-04-01 image route returns 404.
const COHERE_AZURE_IMAGE_ENDPOINT =
    "/models/images/embeddings?api-version=2024-05-01-preview";

const COHERE_AZURE_BASE_URL =
    "https://myceli-prod-eastus.cognitiveservices.azure.com";
const COHERE_AZURE_NATIVE_ENDPOINT = "/providers/cohere/v2/embed";

const nativeEmbedResponse = z.object({
    embeddings: z.object({ float: z.array(z.array(z.number()).nonempty()) }),
    meta: z.object({
        billed_units: z.object({
            text_tokens: z.number().int().nonnegative(),
            image_tokens: z.number().int().nonnegative(),
        }),
    }),
});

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

export async function callCohereAzureNativeEmbed(
    env: CloudflareBindings,
    model: string,
    input: string[] | CohereAzureImageEmbeddingRequest["input"][number],
    dimensions?: number,
    inputType: CohereAzureInputType = "document",
) {
    const payload = Array.isArray(input)
        ? { texts: input }
        : {
              inputs: [
                  {
                      content: [
                          ...(input.text
                              ? [{ type: "text", text: input.text }]
                              : []),
                          {
                              type: "image_url",
                              image_url: { url: input.image },
                          },
                      ],
                  },
              ],
          };
    const response = await fetchCohereAzure(env, COHERE_AZURE_NATIVE_ENDPOINT, {
        model,
        input_type: inputType === "query" ? "search_query" : "search_document",
        embedding_types: ["float"],
        output_dimension: dimensions,
        // Cohere silently keeps the first 128K tokens by default; reject
        // oversized input instead so callers can chunk it.
        truncate: "NONE",
        ...payload,
    });
    const parsed = nativeEmbedResponse.safeParse(
        await response.json().catch(() => undefined),
    );
    const requestId = upstreamRequestId(response.headers);
    if (
        !parsed.success ||
        parsed.data.embeddings.float.length !==
            (Array.isArray(input) ? input.length : 1)
    ) {
        throw new UpstreamError(502, {
            message:
                "Invalid Cohere Azure embedding response or billed token counts",
            requestUrl: new URL(
                COHERE_AZURE_NATIVE_ENDPOINT,
                COHERE_AZURE_BASE_URL,
            ),
            upstreamHeaders: Object.fromEntries(response.headers),
        });
    }

    const billed = parsed.data.meta.billed_units;
    return {
        vectors: parsed.data.embeddings.float.map((embedding, index) => ({
            embedding,
            index,
        })),
        usage: {
            promptTextTokens: billed.text_tokens,
            promptImageTokens: billed.image_tokens,
        } satisfies Usage,
        requestId,
    };
}

async function callCohereAzure(
    env: CloudflareBindings,
    path: string,
    body: CohereAzureEmbeddingRequest | CohereAzureImageEmbeddingRequest,
): Promise<OpenAIEmbeddingResponse> {
    const response = await fetchCohereAzure(env, path, body);
    return {
        ...((await response.json()) as OpenAIEmbeddingResponse),
        upstreamRequestId: upstreamRequestId(response.headers),
    };
}

async function fetchCohereAzure(
    env: CloudflareBindings,
    path: string,
    body: object,
): Promise<Response> {
    const endpoint = `${COHERE_AZURE_BASE_URL}${path}`;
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
    }).catch((cause: unknown) => {
        throw new UpstreamError(502, {
            message: "Cohere Azure request failed",
            requestUrl: new URL(endpoint),
            cause,
        });
    });

    await ensureUpstreamOk(response, endpoint);
    return response;
}

export function extractCohereAzureUsage(
    response: OpenAIEmbeddingResponse,
    modality: "text" | "image" = "text",
): Usage {
    const promptTokens = response.usage?.prompt_tokens;

    if (typeof promptTokens !== "number") {
        throw new Error(
            "Cohere Azure embedding response is missing prompt_tokens",
        );
    }

    // Azure reports one aggregate count for image requests, including any
    // accompanying text, so the complete request is billed at the image rate.
    return modality === "image"
        ? { promptImageTokens: promptTokens }
        : { promptTextTokens: promptTokens };
}
