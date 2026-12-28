import {
    communityAudioSpeechUrl,
    communityAudioTranscriptionsUrl,
} from "@shared/community-endpoint-urls.ts";
import {
    type CommunityEndpointRuntime,
    normalizeCommunityEndpointBearerToken,
} from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import {
    assertTranscriptionResponseFormat,
    UNDIARIZED_TRANSCRIPTION_RESPONSE_FORMATS,
} from "../routes/transcription-response.ts";
import {
    openAICompatibleSpeech,
    openAICompatibleTranscription,
    transcriptionForm,
} from "./openaiCompatible.ts";

export type CommunitySpeechOptions = {
    input: string;
    voice: string;
    responseFormat: string;
};

export async function callCommunitySpeechEndpoint(
    endpoint: CommunityEndpointRuntime,
    options: CommunitySpeechOptions,
    secret: string,
): Promise<Response> {
    // Managed agents are text-only, so a speech endpoint is always external.
    if (endpoint.type !== "proxy") {
        throw new UpstreamError(500, {
            message: `Community speech endpoint '${endpoint.modelId}' is a managed agent`,
        });
    }
    return openAICompatibleSpeech({
        url: communityAudioSpeechUrl(endpoint.baseUrl),
        headers: await authorization(endpoint.bearerTokenCiphertext, secret),
        body: {
            model: endpoint.upstreamModel,
            input: options.input,
            voice: options.voice,
            response_format: options.responseFormat,
        },
        modelId: endpoint.modelId,
        untrusted: true,
    });
}

export type CommunityTranscriptionOptions = {
    file: File;
    language?: string;
    prompt?: string;
    responseFormat?: string;
    temperature?: number;
};

export async function callCommunityTranscriptionEndpoint(
    endpoint: CommunityEndpointRuntime,
    options: CommunityTranscriptionOptions,
    secret: string,
): Promise<Response> {
    // Managed agents are text-only, so a transcription endpoint is always external.
    if (endpoint.type !== "proxy") {
        throw new Error(
            `Community transcription endpoint '${endpoint.modelId}' is a managed agent`,
        );
    }
    const responseFormat = options.responseFormat ?? "json";
    // No diarized_json: we never ask the endpoint to diarize and plain json
    // carries no speaker data, so that branch would answer with segments: [].
    assertTranscriptionResponseFormat(
        responseFormat,
        endpoint.modelId,
        UNDIARIZED_TRANSCRIPTION_RESPONSE_FORMATS,
    );
    return openAICompatibleTranscription({
        url: communityAudioTranscriptionsUrl(endpoint.baseUrl),
        headers: await authorization(endpoint.bearerTokenCiphertext, secret),
        form: transcriptionForm({
            ...options,
            model: endpoint.upstreamModel,
        }),
        file: options.file,
        modelId: endpoint.modelId,
        responseFormat,
        untrusted: true,
    });
}

async function authorization(
    ciphertext: string,
    secret: string,
): Promise<Record<string, string>> {
    const token = await decryptSecret(ciphertext, secret);
    return {
        Authorization: `Bearer ${normalizeCommunityEndpointBearerToken(token)}`,
    };
}
