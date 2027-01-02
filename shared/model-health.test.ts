import { describe, expect, it } from "vitest";
import {
    isModelReliable,
    MIN_RELIABILITY_REQUESTS,
    modelHealthLookup,
} from "./model-health.ts";

describe("isModelReliable", () => {
    it("fails open when there are no recent observations (null or undefined)", () => {
        expect(isModelReliable(null)).toBe(true);
        expect(isModelReliable(undefined)).toBe(true);
        expect(isModelReliable(null, 0)).toBe(true);
        expect(isModelReliable(null, 10)).toBe(true);
    });

    it("treats models with fewer than MIN_RELIABILITY_REQUESTS as reliable even after failures", () => {
        expect(MIN_RELIABILITY_REQUESTS).toBe(5);

        // 1 request, 1 failure (0% success rate)
        expect(isModelReliable(0, 1)).toBe(true);

        // 3 requests, 1 failure (66.7% success rate)
        expect(isModelReliable(66.67, 3)).toBe(true);

        // 4 requests, 2 failures (50% success rate)
        expect(isModelReliable(50, 4)).toBe(true);

        // 4 requests, 4 failures (0% success rate)
        expect(isModelReliable(0, 4)).toBe(true);
    });

    it("keeps the missing-base-model marker (0% of 0 requests) hidden", () => {
        expect(isModelReliable(0, 0)).toBe(false);
    });

    it("applies the >80% success rate cutoff once the sample size reaches MIN_RELIABILITY_REQUESTS", () => {
        // Exactly 5 requests
        expect(isModelReliable(80, 5)).toBe(false);
        expect(isModelReliable(80.1, 5)).toBe(true);
        expect(isModelReliable(100, 5)).toBe(true);

        // 10 requests: 8 successes / 2 failures (80% success rate)
        expect(isModelReliable(80, 10)).toBe(false);

        // 10 requests: 9 successes / 1 failure (90% success rate)
        expect(isModelReliable(90, 10)).toBe(true);

        // 50 requests: 40 successes / 10 failures (80% success rate)
        expect(isModelReliable(80, 50)).toBe(false);

        // 50 requests: 41 successes / 9 failures (82% success rate)
        expect(isModelReliable(82, 50)).toBe(true);
    });

    it("keeps a hidden model hidden until it is above 85%", () => {
        // 79% hides a listed model; 83% keeps a hidden one hidden.
        expect(isModelReliable(79, 50, false)).toBe(false);
        expect(isModelReliable(83, 50, false)).toBe(true);
        expect(isModelReliable(83, 50, true)).toBe(false);
        expect(isModelReliable(85, 50, true)).toBe(false);
        expect(isModelReliable(86, 50, true)).toBe(true);
        // Fail-open rules apply to hidden models too.
        expect(isModelReliable(null, 0, true)).toBe(true);
        expect(isModelReliable(50, 4, true)).toBe(true);
    });

    it("preserves backwards compatibility when requests parameter is omitted", () => {
        expect(isModelReliable(80)).toBe(false);
        expect(isModelReliable(80.1)).toBe(true);
        expect(isModelReliable(79)).toBe(false);
        expect(isModelReliable(100)).toBe(true);
    });
});

describe("modelHealthLookup", () => {
    it("computes health status, requests, and successRate from rollup rows", () => {
        const lookup = modelHealthLookup([
            {
                model: "community/Saauf/test",
                event_type: "generate.text",
                is_rollup: 1,
                status_2xx: 8,
                errors_5xx: 2,
            },
        ]);

        const health = lookup("community/Saauf/test", "text");
        expect(health.requests).toBe(10);
        expect(health.successRate).toBe(80);
        expect(health.status).toBe("down"); // 2/10 = 20% errors >= DOWN_5XX_PERCENT
    });

    it("keeps the status unknown below 10 requests", () => {
        const health = (status_2xx: number, errors_5xx: number) =>
            modelHealthLookup([
                {
                    model: "m",
                    event_type: "generate.image",
                    is_rollup: 1,
                    status_2xx,
                    errors_5xx,
                },
            ])("m", "image");

        // The counts stay visible; only the verdict waits.
        expect(health(3, 1)).toEqual({
            status: "unknown",
            requests: 4,
            successRate: 75,
        });
        expect(health(0, 9).status).toBe("unknown");
        expect(health(9, 0).status).toBe("unknown");
        expect(health(9, 1).status).toBe("degraded");
        expect(health(10, 0).status).toBe("healthy");
    });

    it("returns unknown for unobserved models", () => {
        const lookup = modelHealthLookup([]);
        const health = lookup("community/unknown/model", "text");
        expect(health.requests).toBe(0);
        expect(health.successRate).toBeNull();
        expect(health.status).toBe("unknown");
    });
});
