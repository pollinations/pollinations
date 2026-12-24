import type { CommunityEndpointRuntime } from "@shared/community-endpoints.ts";
import {
    type CommunityEndpointModality,
    type CommunityEndpointVisibility,
    communityEndpointPrices,
} from "@shared/community-endpoints.ts";
import type { ModelInputModality } from "@shared/registry/registry.ts";
import { MODEL_USED_HEADER } from "@shared/registry/usage-headers.ts";
import * as decryptSecretModule from "@shared/secret-encryption.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateCommunityEmbeddings } from "../../src/embeddings/communityEndpoint.ts";
import { callOpenAICompatibleEmbed } from "../../src/embeddings/openai.ts";

const SECRET = "test-better-auth-secret";

function buildRuntime(
    overrides: Partial<CommunityEndpointRuntime> = {},
): CommunityEndpointRuntime {
    return {
        id: "ep-1",
        type: "proxy",
        ownerUserId: "user-1",
        modelId: "owner/bge",
        name: "bge",
        title: null,
        description: "Community embedding model",
        modality: "embedding" as CommunityEndpointModality,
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

function upstreamResponse(
    usage: { prompt_tokens: number; total_tokens: number } = {
        prompt_tokens: 5,
        total_tokens: 5,
    },
) {
    return new Response(
        JSON.stringify({
            object: "list",
            data: [
                { object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 },
            ],
            model: "upstream-model",
            usage,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
    );
}

describe("generateCommunityEmbeddings", () => {
    beforeEach(() => {
        vi.spyOn(decryptSecretModule, "decryptSecret").mockResolvedValue(
            "test-token",
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("forwards the request to the community embeddings endpoint", async () => {
        const endpoint = buildRuntime();
        const fetchMock = vi.fn().mockResolvedValue(upstreamResponse());
        vi.stubGlobal("fetch", fetchMock);

        const response = await generateCommunityEmbeddings(
            endpoint,
            {
                model: "upstream-model",
                encoding_format: "float",
                input: "hello",
            },
            "owner/bge",
            SECRET,
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://example.com/v1/embeddings");
        expect(init.method).toBe("POST");
        expect((init.headers as Record<string, string>).Authorization).toBe(
            "Bearer test-token",
        );
        const body = JSON.parse(init.body as string);
        expect(body).toMatchObject({
            model: "upstream-model",
            input: ["hello"],
            encoding_format: "float",
        });
        expect(response.status).toBe(200);
    });

    it("emits prompt token usage headers for token-priced endpoints", async () => {
        const endpoint = buildRuntime();
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    upstreamResponse({ prompt_tokens: 7, total_tokens: 7 }),
                ),
        );

        const response = await generateCommunityEmbeddings(
            endpoint,
            {
                model: "upstream-model",
                encoding_format: "float",
                input: "hello",
            },
            "owner/bge",
            SECRET,
        );

        expect(response.headers.get(MODEL_USED_HEADER)).toBe("owner/bge");
        expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("7");
    });

    it("rejects task_type for community embedding models", async () => {
        const endpoint = buildRuntime();
        vi.stubGlobal("fetch", vi.fn());

        await expect(
            generateCommunityEmbeddings(
                endpoint,
                {
                    model: "upstream-model",
                    encoding_format: "float",
                    input: "hello",
                    task_type: "RETRIEVAL_QUERY",
                },
                "owner/bge",
                SECRET,
            ),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("rejects input_type for community embedding models", async () => {
        const endpoint = buildRuntime();
        vi.stubGlobal("fetch", vi.fn());

        await expect(
            generateCommunityEmbeddings(
                endpoint,
                {
                    model: "upstream-model",
                    encoding_format: "float",
                    input: "hello",
                    input_type: "query",
                },
                "owner/bge",
                SECRET,
            ),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("returns an empty list without calling upstream for empty input", async () => {
        const endpoint = buildRuntime();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const response = await generateCommunityEmbeddings(
            endpoint,
            { model: "upstream-model", encoding_format: "float", input: [] },
            "owner/bge",
            SECRET,
        );

        expect(fetchMock).not.toHaveBeenCalled();
        const body = (await response.json()) as {
            data: unknown[];
            usage: { prompt_tokens: number };
        };
        expect(body.data).toEqual([]);
        expect(body.usage.prompt_tokens).toBe(0);
    });

    it("requires positive token usage from the upstream", async () => {
        const endpoint = buildRuntime();
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(
                    JSON.stringify({
                        object: "list",
                        data: [
                            {
                                object: "embedding",
                                embedding: [0.1, 0.2],
                                index: 0,
                            },
                        ],
                        model: "upstream-model",
                        usage: { prompt_tokens: 0, total_tokens: 0 },
                    }),
                    { status: 200 },
                ),
            ),
        );

        await expect(
            generateCommunityEmbeddings(
                endpoint,
                {
                    model: "upstream-model",
                    encoding_format: "float",
                    input: "hello",
                },
                "owner/bge",
                SECRET,
            ),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("rejects an upstream that omits token usage entirely", async () => {
        const endpoint = buildRuntime();
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(
                    JSON.stringify({
                        object: "list",
                        data: [
                            {
                                object: "embedding",
                                embedding: [0.1, 0.2],
                                index: 0,
                            },
                        ],
                        model: "upstream-model",
                    }),
                    { status: 200 },
                ),
            ),
        );

        await expect(
            generateCommunityEmbeddings(
                endpoint,
                {
                    model: "upstream-model",
                    encoding_format: "float",
                    input: "hello",
                },
                "owner/bge",
                SECRET,
            ),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("bills promptTextTokens only (no completionTextTokens fallback)", async () => {
        const endpoint = buildRuntime(
            communityEndpointPrices({ promptTextPrice: 0.00001 }),
        );
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    upstreamResponse({ prompt_tokens: 12, total_tokens: 12 }),
                ),
        );

        const response = await generateCommunityEmbeddings(
            endpoint,
            {
                model: "upstream-model",
                encoding_format: "float",
                input: "hello",
            },
            "owner/bge",
            SECRET,
        );

        expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("12");
        expect(
            response.headers.get("x-usage-completion-text-tokens"),
        ).toBeNull();
    });

    it("requires positive token usage even for free endpoints", async () => {
        const endpoint = buildRuntime(
            communityEndpointPrices({ promptTextPrice: 0 }),
        );
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    upstreamResponse({ prompt_tokens: 0, total_tokens: 0 }),
                ),
        );

        await expect(
            generateCommunityEmbeddings(
                endpoint,
                {
                    model: "upstream-model",
                    encoding_format: "float",
                    input: "hello",
                },
                "owner/bge",
                SECRET,
            ),
        ).rejects.toMatchObject({ status: 502 });
    });

    // A token per UTF-8 byte plus 64 template tokens: "hello" is 5 bytes,
    // "héllo日本" 12.
    it.each([
        ["hello", 69, "bills"],
        ["hello", 70, "rejects"],
        ["héllo日本", 76, "bills"],
        ["héllo日本", 77, "rejects"],
    ])("%j with %i prompt tokens: %s", async (input, tokens, outcome) => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                upstreamResponse({
                    prompt_tokens: tokens,
                    total_tokens: tokens,
                }),
            ),
        );

        const call = generateCommunityEmbeddings(
            buildRuntime(),
            {
                model: "upstream-model",
                encoding_format: "float",
                input,
            },
            "owner/bge",
            SECRET,
        );

        if (outcome === "bills") {
            const response = await call;
            expect(response.headers.get("x-usage-prompt-text-tokens")).toBe(
                String(tokens),
            );
        } else {
            await expect(call).rejects.toMatchObject({ status: 502 });
        }
    });
});

describe("regular embedding providers", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("bill prompt_tokens without total_tokens", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({
                    data: [{ embedding: [0.1], index: 0 }],
                    usage: { prompt_tokens: 3 },
                }),
            ),
        );

        const result = await callOpenAICompatibleEmbed({
            url: "https://provider.example/v1/embeddings",
            headers: {},
            model: "m",
            input: ["hello"],
        });

        expect(result.usage).toEqual({ promptTextTokens: 3 });
    });
});
