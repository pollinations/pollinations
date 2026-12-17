import { describe, expect, it } from "vitest";
import type { GeminiEmbedResponse } from "../../src/embeddings/types.ts";
import { extractModalityUsage } from "../../src/embeddings/vertex.ts";

const response = (
    promptTokensDetails: { modality?: string; tokenCount?: number }[],
) => ({ usageMetadata: { promptTokensDetails } }) as GeminiEmbedResponse;

describe("extractModalityUsage", () => {
    it("bills each known modality", () => {
        expect(
            extractModalityUsage(
                response([
                    { modality: "TEXT", tokenCount: 5 },
                    { modality: "IMAGE", tokenCount: 258 },
                ]),
            ),
        ).toEqual({ promptTextTokens: 5, promptImageTokens: 258 });
    });

    it("fails closed on tokens of a modality we have no price for", () => {
        expect(() =>
            extractModalityUsage(
                response([
                    { modality: "TEXT", tokenCount: 5 },
                    { modality: "DOCUMENT", tokenCount: 1032 },
                ]),
            ),
        ).toThrow(/unbillable modality "DOCUMENT"/);
        expect(() =>
            extractModalityUsage(response([{ tokenCount: 7 }])),
        ).toThrow(/unbillable modality/);
    });
});
