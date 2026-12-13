import { describe, expect, it } from "vitest";

import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
    isAccountLevelBlock,
    isContentPolicyViolation,
    providerErrorText,
} from "../../src/image/utils/contentModeration.ts";
import { UpstreamError } from "@shared/error.ts";
import { isRetryableFallbackError } from "../../src/fallback.ts";
import { throwImageError } from "../../src/image/handler.ts";

/** Build a deeply nested `{"error": {"error": ... "x"}}` body iteratively. */
function deepErrorBody(depth: number): string {
    let body = '"x"';
    for (let i = 0; i < depth; i++) body = `{"error":${body}}`;
    return body;
}

/** Realistic shallow provider bodies must keep their exact current text. */
describe("providerErrorText behavior preservation", () => {
    it("joins nested error fields with '; ' like the recursive original", () => {
        const body = JSON.stringify({
            error: { message: "bad prompt", code: "policy" },
        });
        expect(providerErrorText(body)).toBe("bad prompt; policy");
    });

    it("walks arrays and returns non-JSON bodies untouched", () => {
        expect(
            providerErrorText(
                JSON.stringify({ details: [{ msg: "a" }, { msg: "b" }] }),
            ),
        ).toBe("a; b");
        expect(providerErrorText("plain text")).toBe("plain text");
        expect(providerErrorText(null)).toBeUndefined();
        expect(providerErrorText("")).toBeUndefined();
    });

    it("still detects moderation wording nested in an error body", () => {
        expect(
            isContentPolicyViolation(
                providerErrorText(
                    JSON.stringify({ error: { message: "Content flagged" } }),
                ),
            ),
        ).toBe(true);
        expect(isAccountLevelBlock("Your resource has been temporarily blocked")).toBe(
            true,
        );
    });
});

describe("providerErrorText depth cap (issue: deep provider error bodies must not crash the funnel)", () => {
    it("does not throw on a 10,000-level error body (~98 KiB, under every byte cap)", () => {
        const body = deepErrorBody(10_000);
        expect(body.length).toBeLessThan(100 * 1024);
        // Unpatched: RangeError "Maximum call stack size exceeded".
        expect(() => providerErrorText(body)).not.toThrow();
        // Beyond the cap the walker stops descending — a bounded answer, not a
        // crash. The cap only bites on hostile/degenerate bodies; real error
        // bodies nest a handful of levels.
        expect(providerErrorText(body)).toBeUndefined();
        // ...and a body at the cap edge (e.g. 60 levels) still yields its text.
        expect(providerErrorText(deepErrorBody(60))).toBe("x");
    });

    it("classifies a deep body as no content-policy violation instead of crashing", () => {
        const body = deepErrorBody(3_000);
        expect(() =>
            isContentPolicyViolation(providerErrorText(body)),
        ).not.toThrow();
    });

    it("keeps fallback eligibility working when the failure carries a deep body", () => {
        // A primary attempt that charged, then failed with a 500 whose body is
        // hostile-deep. Unpatched, isRetryableFallbackError itself crashes with
        // a RangeError (fallback.ts upstreamFailureText -> providerErrorText),
        // aborting the fallback loop and dropping billedUsage.
        const error = UpstreamError.fromProvider(500, {
            message: "upstream exploded",
            responseBody: deepErrorBody(3_000),
            billedUsage: { completionImageTokens: 1 },
        });
        expect(() => isRetryableFallbackError(error)).not.toThrow();
        expect(isRetryableFallbackError(error)).toBe(true);
    });

    it("throwImageError preserves status and billedUsage when the body is deep", () => {
        const error = UpstreamError.fromProvider(500, {
            message: "upstream exploded",
            responseBody: deepErrorBody(5_000),
            billedUsage: { completionImageTokens: 1 },
        });
        let surfaced: unknown;
        try {
            throwImageError(error);
        } catch (err) {
            surfaced = err;
        }
        expect(surfaced).toBeInstanceOf(UpstreamError);
        const upstream = surfaced as UpstreamError & {
            billedUsage?: unknown;
        };
        expect(upstream.status).toBe(500);
        expect(upstream.billedUsage).toEqual({ completionImageTokens: 1 });
        expect(upstream.errorCode).toBeUndefined();
    });

    it("still converts a nested moderation body to the 422 contract", () => {
        const error = UpstreamError.fromProvider(500, {
            message: "provider failed",
            responseBody: JSON.stringify({
                error: { message: "Image flagged as sensitive" },
            }),
        });
        expect(() => throwImageError(error)).toThrow(UpstreamError);
        try {
            throwImageError(error);
        } catch (err) {
            const upstream = err as UpstreamError;
            expect(upstream.status).toBe(CONTENT_POLICY_STATUS);
            expect(upstream.errorCode).toBe(CONTENT_POLICY_ERROR_CODE);
        }
    });

    it("wide bodies (20,000 sibling keys) stay walkable", () => {
        let obj: Record<string, unknown> = { message: "m" };
        for (let i = 0; i < 20_000; i++) obj[`k${i}`] = "v";
        expect(() =>
            providerErrorText(JSON.stringify(obj)),
        ).not.toThrow();
    });
});
