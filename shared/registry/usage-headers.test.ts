import { describe, expect, it } from "vitest";
import { ResponseUsageSchema } from "../schemas/openai.ts";
import {
    buildUsageHeaders,
    openaiUsageToUsage,
    parseUsageHeaders,
    responsesUsageToUsage,
} from "./usage-headers.ts";

describe("ResponseUsageSchema and usage-headers sanitization", () => {
    it("rejects negative or non-numeric cache_creation_input_tokens in ResponseUsageSchema", () => {
        expect(
            ResponseUsageSchema.safeParse({
                input_tokens: 100,
                output_tokens: 50,
                total_tokens: 150,
                input_tokens_details: {
                    cache_creation_input_tokens: -1_900_000,
                },
            }).success,
        ).toBe(false);

        expect(
            ResponseUsageSchema.safeParse({
                input_tokens: 100_000,
                output_tokens: 50,
                total_tokens: 100_050,
                input_tokens_details: {
                    cache_creation_input_tokens: "x",
                },
            }).success,
        ).toBe(false);

        expect(
            ResponseUsageSchema.safeParse({
                input_tokens: 100,
                output_tokens: 50,
                total_tokens: 150,
                input_tokens_details: {
                    cache_creation_input_tokens: 40,
                },
            }).success,
        ).toBe(true);
    });

    it("blocks negative and non-numeric detail injection in responsesUsageToUsage", () => {
        const negUsage = responsesUsageToUsage({
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: 150,
            input_tokens_details: { cache_creation_input_tokens: -1_900_000 },
        });
        expect(negUsage.promptTextTokens).toBe(100);
        expect(negUsage.promptCacheWriteTokens).toBe(0);
        expect(negUsage.completionTextTokens).toBe(50);

        const negHeaders = buildUsageHeaders("test-model", negUsage);
        expect(negHeaders["x-usage-prompt-text-tokens"]).toBe("100");
        expect(negHeaders["x-usage-completion-text-tokens"]).toBe("50");

        const strUsage = responsesUsageToUsage({
            input_tokens: 100_000,
            output_tokens: 50,
            total_tokens: 100_050,
            input_tokens_details: {
                cache_creation_input_tokens: "x" as unknown as number,
            },
        });
        expect(strUsage.promptTextTokens).toBe(100_000);
        expect(strUsage.promptCacheWriteTokens).toBe(0);
        expect(strUsage.completionTextTokens).toBe(50);

        const nanUsage = openaiUsageToUsage({
            prompt_tokens: 200,
            completion_tokens: 80,
            total_tokens: 280,
            prompt_tokens_details: {
                cached_tokens: Number.NaN,
                cache_creation_input_tokens: Number.POSITIVE_INFINITY,
            },
        });
        expect(nanUsage.promptTextTokens).toBe(200);
        expect(nanUsage.promptCachedTokens).toBe(0);
        expect(nanUsage.promptCacheWriteTokens).toBe(0);
        expect(nanUsage.completionTextTokens).toBe(80);
    });

    it("ignores negative, zero, NaN, and Infinity values in parseUsageHeaders", () => {
        const parsed = parseUsageHeaders({
            "x-usage-prompt-text-tokens": "-50",
            "x-usage-completion-text-tokens": "NaN",
            "x-usage-prompt-cached-tokens": "Infinity",
            "x-usage-prompt-image-tokens": "0",
            "x-usage-completion-reasoning-tokens": "25",
        });
        expect(parsed).toEqual({ completionReasoningTokens: 25 });
    });

    it("normalizes and round-trips valid Responses usage accurately", () => {
        const usage = responsesUsageToUsage({
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: 150,
            input_tokens_details: {
                cached_tokens: 20,
                cache_creation_input_tokens: 40,
            },
            output_tokens_details: {
                reasoning_tokens: 15,
            },
        });
        expect(usage.promptTextTokens).toBe(40);
        expect(usage.promptCachedTokens).toBe(20);
        expect(usage.promptCacheWriteTokens).toBe(40);
        expect(usage.completionTextTokens).toBe(35);
        expect(usage.completionReasoningTokens).toBe(15);

        const roundTripped = parseUsageHeaders(
            buildUsageHeaders("test-model", usage),
        );
        expect(roundTripped).toEqual({
            promptTextTokens: 40,
            promptCachedTokens: 20,
            promptCacheWriteTokens: 40,
            completionTextTokens: 35,
            completionReasoningTokens: 15,
        });
    });
});
