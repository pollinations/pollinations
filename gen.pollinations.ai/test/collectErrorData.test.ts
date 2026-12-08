import { UpstreamError } from "@shared/error.ts";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { collectErrorData } from "@/middleware/track.ts";

describe("collectErrorData", () => {
    it("records the UpstreamError's explicit errorCode in analytics", () => {
        const error = new UpstreamError(422, {
            message: "blocked by moderation",
            errorCode: "content_policy_violation",
        });

        const data = collectErrorData(422, error);

        expect(data.errorResponseCode).toBe("content_policy_violation");
    });

    it("falls back to the status-derived code when no errorCode is set", () => {
        const data = collectErrorData(500, new Error("boom"));

        expect(data.errorResponseCode).toBe("INTERNAL_ERROR");
    });

    it("records why a Durable Object call failed", () => {
        const cause = Object.assign(new Error("Network connection lost."), {
            retryable: true,
        });
        const error = new HTTPException(503, {
            message: "Generation coordination is unavailable",
            cause,
        });

        const data = collectErrorData(503, error);

        expect(data.errorSource).toBe("durable-object");
        expect(data.errorMessage).toBe(
            "Generation coordination is unavailable (retryable: Network connection lost.)",
        );
    });

    it("records the cause of other internal errors", () => {
        const error = new HTTPException(503, {
            message: "Generation cache is temporarily unavailable",
            cause: new Error("R2 read failed"),
        });

        const data = collectErrorData(503, error);

        expect(data.errorSource).toBeUndefined();
        expect(data.errorMessage).toBe(
            "Generation cache is temporarily unavailable (R2 read failed)",
        );
    });
});
