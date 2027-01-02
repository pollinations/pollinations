// AUDIT — the community transcription and embeddings endpoints buffered their
// whole response bodies without the byte cap every other community path
// applies, so a registered endpoint could push the Worker isolate past its
// 128 MB memory limit (error 1102, in-flight requests in the same isolate die).
// These tests pin the capped reads: an oversized endpoint answer is rejected
// as a 502 before it is buffered, and small valid answers still parse.

import {
    communityEndpointPrices,
    type ProxyCommunityEndpointRuntime,
} from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import { pcmToWav } from "@shared/pcm-to-wav.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import { describe, expect, it, vi } from "vitest";
import { callCommunityTranscriptionEndpoint } from "../src/audio/communityEndpoint.ts";
import { generateCommunityEmbeddings } from "../src/embeddings/communityEndpoint.ts";

const SECRET = "audit-test-secret";
const MB = 1024 * 1024;
const OVERSIZED = 64 * MB; // > MAX_COMMUNITY_MEDIA_RESPONSE_BYTES (~26.7 MB)

function endpoint(): ProxyCommunityEndpointRuntime {
    return {
        id: "community-endpoint-audit",
        ownerUserId: "audit-owner",
        modelId: "audit-owner/oversized",
        api: "chat_completions",
        name: "oversized",
        title: "Oversized",
        description: null,
        type: "proxy",
        modality: "transcription",
        imagePricing: "request",
        inputModalities: null,
        baseUrl: "https://community.example.test/openai",
        upstreamModel: "upstream",
        bearerTokenCiphertext: "encrypted",
        visibility: "public",
        paidOnly: false,
        perUserRpm: null,
        fallbacks: [],
        ...communityEndpointPrices({}),
    };
}

// Chunked, no content-length: forces the streaming cap path, the one that
// used to buffer the whole body.
function oversizedJsonResponse(prefix: string, suffix: string): Response {
    const encoder = new TextEncoder();
    const filler = "A".repeat(MB);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(prefix));
        },
        pull(controller) {
            if (sent < OVERSIZED) {
                controller.enqueue(encoder.encode(filler));
                sent += filler.length;
                return;
            }
            controller.enqueue(encoder.encode(suffix));
            controller.close();
        },
    });
    return new Response(stream, { status: 200 });
}

async function withStubbedFetch(
    responseFactory: () => Response | Promise<Response>,
    probe: () => Promise<unknown>,
): Promise<unknown> {
    const fetchMock = vi.fn(responseFactory);
    vi.stubGlobal("fetch", fetchMock);
    try {
        return await probe();
    } finally {
        vi.unstubAllGlobals();
    }
}

describe("community endpoint response caps", () => {
    it("rejects an oversized transcription response instead of buffering it", async () => {
        const ep = {
            ...endpoint(),
            bearerTokenCiphertext: await encryptSecret(
                "upstream-token",
                SECRET,
            ),
        };
        const error = await withStubbedFetch(
            () => oversizedJsonResponse('{"text":"', '","duration":1}'),
            () =>
                callCommunityTranscriptionEndpoint(
                    ep,
                    {
                        file: new File(
                            [pcmToWav(new Uint8Array(1024), 16_000)],
                            "a.wav",
                            { type: "audio/wav" },
                        ),
                    },
                    SECRET,
                ),
        ).then(
            () => null,
            (thrown: unknown) => thrown,
        );

        expect(error).toBeInstanceOf(UpstreamError);
        expect((error as Error).message).toContain("too large");
    });

    it("rejects an oversized embeddings response instead of buffering it", async () => {
        const ep = {
            ...endpoint(),
            bearerTokenCiphertext: await encryptSecret(
                "upstream-token",
                SECRET,
            ),
        };
        const error = await withStubbedFetch(
            () =>
                oversizedJsonResponse(
                    '{"data":[{"object":"embedding","index":0,"embedding":[1,2,3]}],"model":"upstream","usage":{"prompt_tokens":',
                    ',"total_tokens":1}}',
                ),
            () =>
                generateCommunityEmbeddings(
                    ep,
                    {
                        model: "audit-owner/oversized",
                        input: ["hello"],
                        encoding_format: "float",
                    },
                    "audit-owner/oversized",
                    SECRET,
                ),
        ).then(
            () => null,
            (thrown: unknown) => thrown,
        );

        expect(error).toBeInstanceOf(UpstreamError);
        expect((error as Error).message).toContain("too large");
    });

    it("still parses a small valid transcription response", async () => {
        const ep = {
            ...endpoint(),
            bearerTokenCiphertext: await encryptSecret(
                "upstream-token",
                SECRET,
            ),
        };
        const out = (await withStubbedFetch(
            async () =>
                new Response(
                    JSON.stringify({
                        text: "hello",
                        duration: 2,
                        language: "en",
                    }),
                    {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    },
                ),
            () =>
                callCommunityTranscriptionEndpoint(
                    ep,
                    {
                        file: new File(
                            [pcmToWav(new Uint8Array(1024), 16_000)],
                            "a.wav",
                            { type: "audio/wav" },
                        ),
                    },
                    SECRET,
                ),
        )) as Response;

        const parsed = (await out.json()) as { text: string };
        expect(parsed.text).toBe("hello");
    });

    it("still parses a small valid embeddings response", async () => {
        const ep = {
            ...endpoint(),
            bearerTokenCiphertext: await encryptSecret(
                "upstream-token",
                SECRET,
            ),
        };
        const out = (await withStubbedFetch(
            async () =>
                new Response(
                    JSON.stringify({
                        object: "list",
                        data: [
                            {
                                object: "embedding",
                                index: 0,
                                embedding: [0.1, 0.2],
                            },
                        ],
                        model: "upstream",
                        usage: { prompt_tokens: 4, total_tokens: 4 },
                    }),
                    {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    },
                ),
            () =>
                generateCommunityEmbeddings(
                    ep,
                    {
                        model: "audit-owner/oversized",
                        input: ["hello"],
                        encoding_format: "float",
                    },
                    "audit-owner/oversized",
                    SECRET,
                ),
        )) as Response;

        expect(out.status).toBe(200);
    });
});
