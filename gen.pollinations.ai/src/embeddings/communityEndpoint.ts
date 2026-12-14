import { communityEmbeddingsUrl } from "@shared/community-endpoint-urls.ts";
import {
    COMMUNITY_ENDPOINT_TIMEOUT_MS,
    type CommunityEndpointRuntime,
    normalizeCommunityEndpointBearerToken,
} from "@shared/community-endpoints.ts";
import { MAX_COMMUNITY_MEDIA_RESPONSE_BYTES } from "@shared/community-media.ts";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    getOpenAIEmbeddingUsage,
} from "@shared/registry/usage-headers.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import { CreateEmbeddingResponseSchema } from "@/schemas/embeddings.ts";
import { badRequest, inputToText, normalizeInputs } from "./input.ts";
import type { EmbeddingRequest } from "./types.ts";

// Special tokens and instruction prefixes a server may add to each input.
const COMMUNITY_TEMPLATE_TOKENS_PER_INPUT = 64;

export async function generateCommunityEmbeddings(
    endpoint: CommunityEndpointRuntime,
    request: EmbeddingRequest,
    responseModel: string,
    secret: string,
): Promise<Response> {
    if (request.task_type) {
        badRequest("task_type is not supported by community embedding models");
    }
    if (request.input_type) {
        badRequest("input_type is not supported by community embedding models");
    }

    const inputs = normalizeInputs(request.input).map(inputToText);
    if (inputs.length === 0) {
        return embeddingResponse(responseModel, [], 0, {});
    }

    const upstreamUrl = communityEmbeddingsUrl(endpoint.baseUrl);

    // Managed agents are text-only, so an embedding endpoint is always
    // external and carries an upstream bearer credential.
    if (endpoint.type !== "proxy") {
        throw new UpstreamError(502, {
            message: `Community embedding endpoint '${endpoint.modelId}' is a managed agent`,
            requestUrl: new URL(upstreamUrl),
        });
    }

    const bearerToken = await decryptSecret(
        endpoint.bearerTokenCiphertext,
        secret,
    );
    let response: Response;
    try {
        response = await fetch(upstreamUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${normalizeCommunityEndpointBearerToken(
                    bearerToken,
                )}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: endpoint.upstreamModel,
                input: inputs,
                encoding_format: request.encoding_format,
                ...(request.dimensions
                    ? { dimensions: request.dimensions }
                    : {}),
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
        });
    } catch (error) {
        throw new UpstreamError(502, {
            message:
                "Community embedding endpoint timed out or could not connect",
            requestUrl: new URL(upstreamUrl),
            cause: error,
        });
    }

    await ensureUpstreamOk(response, upstreamUrl);
    const text = await readResponseText(
        response,
        MAX_COMMUNITY_MEDIA_RESPONSE_BYTES,
        () => {
            throw new UpstreamError(502, {
                message: "Community embedding response is too large",
                requestUrl: new URL(upstreamUrl),
            });
        },
    );
    let body: unknown = null;
    try {
        body = JSON.parse(text);
    } catch {
        body = null;
    }
    const usage = getOpenAIEmbeddingUsage(body);

    const parsed = CreateEmbeddingResponseSchema.safeParse({
        ...(body && typeof body === "object" ? body : {}),
        model: responseModel,
        usage: usage ?? { prompt_tokens: 0, total_tokens: 0 },
    });
    if (!parsed.success) {
        throw invalidResponse(
            upstreamUrl,
            "Community embedding endpoint returned an invalid OpenAI response",
        );
    }

    const data = [...parsed.data.data].sort((a, b) => a.index - b.index);
    const expectedEncoding = request.encoding_format === "base64";
    if (
        data.length !== inputs.length ||
        data.some(
            (item, index) =>
                item.index !== index ||
                !isValidEmbedding(
                    item.embedding,
                    expectedEncoding,
                    request.dimensions,
                ),
        )
    ) {
        throw invalidResponse(
            upstreamUrl,
            "Community embedding endpoint returned invalid embedding data",
        );
    }

    if (
        !usage ||
        typeof usage.prompt_tokens !== "number" ||
        usage.prompt_tokens <= 0
    ) {
        throw invalidResponse(
            upstreamUrl,
            "Community embedding endpoint did not return positive prompt token usage required for billing",
        );
    }
    // The endpoint's owner earns from the tokens it reports, so more than a
    // token per input byte plus a template per input is never billed.
    const encoder = new TextEncoder();
    const limit = inputs.reduce(
        (sum, input) =>
            sum +
            encoder.encode(input).length +
            COMMUNITY_TEMPLATE_TOKENS_PER_INPUT,
        0,
    );
    if (!(usage.prompt_tokens <= limit)) {
        throw invalidResponse(
            upstreamUrl,
            `Community embedding endpoint reported ${usage.prompt_tokens} prompt tokens, more than its input can hold (${limit})`,
        );
    }
    const billableUsage: Usage = { promptTextTokens: usage.prompt_tokens };
    return embeddingResponse(
        responseModel,
        data,
        usage.prompt_tokens,
        billableUsage,
    );
}

function isValidEmbedding(
    embedding: number[] | string,
    base64: boolean,
    dimensions?: number,
): boolean {
    if (!base64) {
        return (
            Array.isArray(embedding) &&
            embedding.length > 0 &&
            (!dimensions || embedding.length === dimensions)
        );
    }
    if (typeof embedding !== "string" || embedding.length === 0) return false;
    try {
        const byteLength = atob(embedding).length;
        return (
            byteLength > 0 &&
            byteLength % 4 === 0 &&
            (!dimensions || byteLength === dimensions * 4)
        );
    } catch {
        return false;
    }
}

function embeddingResponse(
    model: string,
    data: unknown[],
    promptTokens: number,
    billableUsage: Usage,
): Response {
    return Response.json(
        {
            object: "list",
            data,
            model,
            usage: {
                prompt_tokens: promptTokens,
                total_tokens: promptTokens,
            },
        },
        {
            headers: buildUsageHeaders(model, billableUsage),
        },
    );
}

function invalidResponse(url: string, message: string): UpstreamError {
    return new UpstreamError(502, {
        message,
        requestUrl: new URL(url),
    });
}
