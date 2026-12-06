// The community transcription and embeddings endpoints buffered whole upstream
// responses without the byte cap every other community path applies through
// shared/response-bytes.ts, so a registered endpoint could push the Worker
// isolate past its memory limit. These tests pin the capped reads: an
// oversized endpoint answer is rejected as a 502 before it is buffered, and
// small valid answers still parse.
import type { CommunityEndpointRuntime } from "@shared/community-endpoints.ts";
import {
    type CommunityEndpointModality,
    type CommunityEndpointVisibility,
    communityEndpointPrices,
} from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import type { ModelInputModality } from "@shared/registry/registry.ts";
import * as decryptSecretModule from "@shared/secret-encryption.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callCommunityTranscriptionEndpoint } from "../src/audio/communityEndpoint.ts";
import { generateCommunityEmbeddings } from "../src/embeddings/communityEndpoint.ts";

const SECRET = "test-better-auth-secret";
const MB = 1024 * 1024;
const OVERSIZED = 64 * MB; // > MAX_COMMUNITY_MEDIA_RESPONSE_BYTES (~26.7 MB)

function buildRuntime(
    overrides: Partial<CommunityEndpointRuntime> = {},
): CommunityEndpointRuntime {
    return {
        id: "ep-cap",
        type: "proxy",
        ownerUserId: "user-1",
        modelId: "owner/upstream-model",
        name: "upstream",
        title: null,
        description: "Community upstream model",
        modality: "text" as CommunityEndpointModality,
        imagePricing: "request",
        inputModalities: ["text"] as ModelInputModality[],
        baseUrl: "https://example.com/v1",
        upstreamModel: "upstream-model",
        paidOnly: false,
        bearerTokenCiphertext: "ciphertext",
        visibility: "public" as CommunityEndpointVisibility,
        delegatesGeneration: false,
        fallbackModelIds: [],
        disabledAt: null,
        disabledReason: null,
        ...communityEndpointPrices({
            promptTextPrice: 0.00001,
        }),
        ...overrides,
    } as unknown as CommunityEndpointRuntime;
}

// Chunked, no content-length: forces the streaming cap path.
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

async function oversizedError(
    responseFactory: () => Response,
    probe: () => Promise<unknown>,
): Promise<unknown> {
    const fetchMock = vi.fn().mockResolvedValue(responseFactory());
    vi.stubGlobal("fetch", fetchMock);
    try {
        return await probe().then(
            () => null,
            (thrown: unknown) => thrown,
        );
    } finally {
        vi.unstubAllGlobals();
    }
}

describe("community endpoint response caps", () => {
    beforeEach(() => {
        vi.spyOn(decryptSecretModule, "decryptSecret").mockResolvedValue(
            "test-token",
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("rejects an oversized transcription response instead of buffering it", async () => {
        const endpoint = buildRuntime();
        const thrown = await oversizedError(
            () => oversizedJsonResponse('{"text":"', '","duration":1}'),
            () =>
                callCommunityTranscriptionEndpoint(
                    endpoint,
                    {
                        file: new File([new Uint8Array(1024)], "a.mp3", {
                            type: "audio/mpeg",
                        }),
                    },
                    SECRET,
                ),
        );

        expect(thrown).toBeInstanceOf(UpstreamError);
        expect((thrown as Error).message).toContain("too large");
    });

    it("rejects an oversized embeddings response instead of buffering it", async () => {
        const endpoint = buildRuntime();
        const fetchMock = vi.fn().mockResolvedValue(
            new Response("{}", {
                status: 200,
                headers: {
                    "content-type": "application/json",
                    // Declared size above the cap: the reader rejects before
                    // buffering anything (content-length fast path).
                    "content-length": String(64 * MB),
                },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const thrown = await generateCommunityEmbeddings(
            endpoint,
            {
                model: "upstream-model",
                encoding_format: "float",
                input: ["hello"],
            },
            "owner/upstream-model",
            SECRET,
        ).then(
            () => null,
            (err: unknown) => err,
        );

        expect(thrown).toBeInstanceOf(UpstreamError);
        expect((thrown as Error).message).toContain("too large");
        vi.unstubAllGlobals();
    });

    it("still parses a small valid transcription response", async () => {
        const endpoint = buildRuntime();
        const fetchMock = vi.fn().mockResolvedValue(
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
        );
        vi.stubGlobal("fetch", fetchMock);

        const out = await callCommunityTranscriptionEndpoint(
            endpoint,
            {
                file: new File([new Uint8Array(1024)], "a.mp3", {
                    type: "audio/mpeg",
                }),
            },
            SECRET,
        );

        const parsed = (await out.json()) as { text: string };
        expect(parsed.text).toBe("hello");
        vi.unstubAllGlobals();
    });

    it("still parses a small valid embeddings response", async () => {
        const endpoint = buildRuntime();
        const fetchMock = vi.fn().mockResolvedValue(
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
                    model: "upstream-model",
                    usage: { prompt_tokens: 4, total_tokens: 4 },
                }),
                {
                    status: 200,
                    headers: { "content-type": "application/json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const out = await generateCommunityEmbeddings(
            endpoint,
            {
                model: "upstream-model",
                encoding_format: "float",
                input: ["hello"],
            },
            "owner/upstream-model",
            SECRET,
        );

        expect(out.status).toBe(200);
        vi.unstubAllGlobals();
    });
});
