import { communityEmbeddingsUrl } from "@shared/community-endpoint-urls.ts";
import {
    type CommunityEndpointRuntime,
    normalizeCommunityEndpointBearerToken,
} from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import { embeddingsResponse, toEmbeddingData } from "./handler.ts";
import { badRequest, inputToText, normalizeInputs } from "./input.ts";
import { callOpenAICompatibleEmbed } from "./openai.ts";
import type { EmbeddingRequest } from "./types.ts";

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
        return embeddingsResponse(responseModel, [], {});
    }

    const url = communityEmbeddingsUrl(endpoint.baseUrl);
    // Managed agents are text-only, so an embedding endpoint is always
    // external and carries an upstream bearer credential.
    if (endpoint.type !== "proxy") {
        throw new UpstreamError(502, {
            message: `Community embedding endpoint '${endpoint.modelId}' is a managed agent`,
            requestUrl: new URL(url),
        });
    }
    const bearerToken = await decryptSecret(
        endpoint.bearerTokenCiphertext,
        secret,
    );
    const result = await callOpenAICompatibleEmbed({
        url,
        headers: {
            Authorization: `Bearer ${normalizeCommunityEndpointBearerToken(
                bearerToken,
            )}`,
        },
        model: endpoint.upstreamModel,
        input: inputs,
        dimensions: request.dimensions,
        untrusted: true,
    });
    return embeddingsResponse(
        responseModel,
        toEmbeddingData(result.data, request.encoding_format),
        result.usage,
    );
}
