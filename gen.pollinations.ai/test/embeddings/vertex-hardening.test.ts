import { UpstreamError } from "@shared/error.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_UPSTREAM_TIMEOUT_MS } from "../../src/embeddings/limits.ts";
import type { GeminiEmbedResponse } from "../../src/embeddings/types.ts";
import {
    callGeminiEmbed,
    extractModalityUsage,
} from "../../src/embeddings/vertex.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";

const ORIGINAL_GOOGLE_PROJECT_ID = process.env.GOOGLE_PROJECT_ID;

beforeEach(() => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
        "test-google-access-token",
    );
    process.env.GOOGLE_PROJECT_ID = "test-project";
});

afterEach(() => {
    process.env.GOOGLE_PROJECT_ID = ORIGINAL_GOOGLE_PROJECT_ID;
    vi.restoreAllMocks();
});

function geminiEmbedResponse(details: unknown): Response {
    return Response.json({
        embedding: { values: [0.1, 0.2] },
        usageMetadata: { promptTokensDetails: details },
    });
}

describe("Vertex embedding upstream hardening", () => {
    it("pins redirect: manual and sets an AbortSignal timeout on the Vertex embed fetch", async () => {
        const seenInits: (RequestInit | undefined)[] = [];
        const seenUrls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                seenInits.push(init);
                seenUrls.push(String(input));
                return geminiEmbedResponse([
                    { modality: "TEXT", tokenCount: 5 },
                ]);
            },
        );

        const result = await callGeminiEmbed("gemini-embedding-2", [
            { text: "hi" },
        ]);

        expect(seenUrls).toHaveLength(1);
        expect(seenUrls[0]).toContain(
            "aiplatform.us.rep.googleapis.com/v1/projects/test-project/",
        );
        expect(seenInits).toHaveLength(1);
        expect(seenInits[0]?.redirect).toBe("manual");
        expect(seenInits[0]?.signal).toBeInstanceOf(AbortSignal);
        expect(result.embedding.values).toEqual([0.1, 0.2]);
        expect(extractModalityUsage(result)).toEqual({ promptTextTokens: 5 });
    });

    it("wraps network/timeout failures from the Vertex embed fetch as UpstreamError 502", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValue(
            new DOMException("The operation timed out.", "TimeoutError"),
        );

        await expect(
            callGeminiEmbed("gemini-embedding-2", [{ text: "hi" }]),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("aborts a never-resolving Vertex embed fetch at the deadline and wraps it as 502", async () => {
        // Fake timers cannot drive Workerd's native AbortSignal.timeout, and
        // the Workers pool bypasses vi.mock for source modules, so the deadline
        // is monkeypatched at AbortSignal.timeout itself: the shim records the
        // requested duration and compresses it to 50ms. The fetch mock never
        // settles on its own; it only rejects when the request's AbortSignal
        // fires, proving callGeminiEmbed wired the timeout into the fetch.
        const seenTimeouts: number[] = [];
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
            seenTimeouts.push(ms);
            return realTimeout(Math.min(ms, 50));
        });
        vi.spyOn(globalThis, "fetch").mockImplementation(
            (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => {
                        reject(
                            new DOMException(
                                "The operation timed out.",
                                "TimeoutError",
                            ),
                        );
                    });
                }),
        );

        await expect(
            callGeminiEmbed("gemini-embedding-2", [{ text: "hi" }]),
        ).rejects.toMatchObject({ status: 502 });

        expect(seenTimeouts).toEqual([EMBEDDING_UPSTREAM_TIMEOUT_MS]);
    });

    it.each([-500, 1.5, NaN, Infinity])(
        "rejects invalid per-modality token counts (%s) with a 502 UpstreamError",
        (badTokenCount) => {
            const payload: GeminiEmbedResponse = {
                embedding: { values: [0.1] },
                usageMetadata: {
                    promptTokensDetails: [
                        { modality: "TEXT", tokenCount: badTokenCount },
                    ],
                },
            };

            let thrown: unknown;
            try {
                extractModalityUsage(payload);
            } catch (error) {
                thrown = error;
            }

            expect(thrown).toBeInstanceOf(UpstreamError);
            expect(thrown).toMatchObject({ status: 502 });
        },
    );

    it("accepts valid non-negative integer per-modality token counts", () => {
        const payload: GeminiEmbedResponse = {
            embedding: { values: [0.1] },
            usageMetadata: {
                promptTokensDetails: [
                    { modality: "TEXT", tokenCount: 3 },
                    { modality: "TEXT", tokenCount: 4 },
                    { modality: "IMAGE", tokenCount: 0 },
                ],
            },
        };

        expect(extractModalityUsage(payload)).toEqual({
            promptTextTokens: 7,
            promptImageTokens: 0,
        });
    });
});
