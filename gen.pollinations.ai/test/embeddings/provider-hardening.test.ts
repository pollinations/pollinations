import { afterEach, describe, expect, it, vi } from "vitest";
import {
    callCohereAzureEmbed,
    extractCohereAzureUsage,
} from "../../src/embeddings/cohereAzure.ts";
import { callCohereBedrockEmbed } from "../../src/embeddings/cohereBedrock.ts";
import {
    callHostedEmbed,
    extractHostedUsage,
} from "../../src/embeddings/hosted.ts";
import {
    callOpenAIEmbed,
    extractOpenAIUsage,
} from "../../src/embeddings/openai.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

const mockEnv = {
    OPENAI_API_KEY: "test-openai",
    AZURE_MYCELI_PROD_API_KEY: "test-azure",
    DEEPINFRA_API_KEY: "test-deepinfra",
    FIREWORKS_NEO_API_KEY: "test-fireworks",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
} as unknown as CloudflareBindings;

describe("Embedding provider upstream hardening", () => {
    it("pins redirect: manual and sets an AbortSignal timeout on OpenAI, Cohere Azure, Hosted, and Bedrock fetches", async () => {
        const seenInits: (RequestInit | undefined)[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                seenInits.push(init);
                const url = String(input);
                if (url.includes("bedrock-runtime")) {
                    return new Response(
                        JSON.stringify({ embeddings: { float: [[0.1, 0.2]] } }),
                        {
                            status: 200,
                            headers: {
                                "content-type": "application/json",
                                "x-amzn-bedrock-input-token-count": "12",
                            },
                        },
                    );
                }
                return Response.json({
                    object: "list",
                    data: [{ object: "embedding", embedding: [0.1], index: 0 }],
                    usage: { prompt_tokens: 12, total_tokens: 12 },
                });
            },
        );

        await callOpenAIEmbed(
            mockEnv,
            "text-embedding-3-small",
            ["hi"],
            undefined,
            "openai",
        );
        await callCohereAzureEmbed(mockEnv, "embed-v-4-0", ["hi"]);
        await callHostedEmbed(mockEnv, "deepinfra", "Qwen/Qwen3-Embedding-8B", [
            "hi",
        ]);
        await callCohereBedrockEmbed(mockEnv, "global.cohere.embed-v4:0", [
            "hi",
        ]);

        expect(seenInits).toHaveLength(4);
        for (const init of seenInits) {
            expect(init?.redirect).toBe("manual");
            expect(init?.signal).toBeInstanceOf(AbortSignal);
        }
    });

    it("wraps network/timeout failures from OpenAI and Hosted embedding fetches as UpstreamError 502", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValue(
            new DOMException("The operation timed out.", "TimeoutError"),
        );

        await expect(
            callOpenAIEmbed(
                mockEnv,
                "text-embedding-3-small",
                ["hi"],
                undefined,
                "openai",
            ),
        ).rejects.toMatchObject({ status: 502 });

        await expect(
            callHostedEmbed(
                mockEnv,
                "fireworks",
                "accounts/fireworks/models/qwen3-embedding-8b",
                ["hi"],
            ),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("rejects malformed Bedrock responses missing embeddings with 502", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            new Response(JSON.stringify({}), {
                status: 200,
                headers: {
                    "content-type": "application/json",
                    "x-amzn-bedrock-input-token-count": "5",
                },
            }),
        );

        await expect(
            callCohereBedrockEmbed(mockEnv, "global.cohere.embed-v4:0", ["hi"]),
        ).rejects.toMatchObject({ status: 502 });
    });

    it.each([undefined, NaN, Infinity, -Infinity, -1, 1.5])(
        "rejects invalid prompt_tokens (%s) in OpenAI, Cohere Azure, and Hosted usage extractors with 502",
        (badTokens) => {
            const payload = {
                object: "list" as const,
                data: [],
                usage: { prompt_tokens: badTokens as number },
            };
            expect(() => extractOpenAIUsage(payload)).toThrow();
            expect(() => extractCohereAzureUsage(payload, "text")).toThrow();
            expect(() => extractCohereAzureUsage(payload, "image")).toThrow();
            expect(() => extractHostedUsage(payload)).toThrow();
        },
    );

    it("accepts valid non-negative integer prompt_tokens across all extractors", () => {
        const payload = {
            object: "list" as const,
            data: [],
            usage: { prompt_tokens: 42 },
        };
        expect(extractOpenAIUsage(payload)).toEqual({ promptTextTokens: 42 });
        expect(extractCohereAzureUsage(payload, "text")).toEqual({
            promptTextTokens: 42,
        });
        expect(extractCohereAzureUsage(payload, "image")).toEqual({
            promptImageTokens: 42,
        });
        expect(extractHostedUsage(payload)).toEqual({ promptTextTokens: 42 });
    });
});
