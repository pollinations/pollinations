import { UpstreamError } from "@shared/error.ts";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { collectErrorData } from "@/middleware/track.ts";
import { UserImageError } from "@/userImage.ts";

describe("collectErrorData", () => {
    it("records the UpstreamError's explicit errorCode in analytics", () => {
        const error = new UpstreamError(422, {
            message: "blocked by moderation",
            errorCode: "content_policy_violation",
        });

        const data = collectErrorData(422, error);

        expect(data.errorResponseCode).toBe("content_policy_violation");
    });

    it.each([
        ["error code: 1033\nprivate-marker", "CLOUDFLARE_1033"],
        ["<h1><span>Error</span> <b>1016</b></h1>", "CLOUDFLARE_1016"],
        ["private-marker seed 1033", "UNKNOWN_ERROR"],
        ["error code: 10330", "UNKNOWN_ERROR"],
    ])(
        "keeps only a labeled 530 subcode in telemetry: %s",
        (body, expected) => {
            const error = UpstreamError.fromProvider(530, {
                requestUrl: new URL("https://gpu.test/generate?private-marker"),
                responseBody: body,
            });
            const data = collectErrorData(530, error);
            expect(data).toMatchObject({
                upstreamStatus: 530,
                errorSource: "gpu.test",
                errorResponseCode: expected,
            });
            expect(JSON.stringify(data)).not.toContain("private-marker");
            expect(error.errorCode).toBeUndefined();
        },
    );

    it("shares the failure category with the endpoint owner without provider text", () => {
        const error = UpstreamError.fromProvider(502, {
            message: "provider timeout with private-marker",
            responseBody: "private-marker",
        });
        const data = collectErrorData(502, error);
        expect(data.errorMessage).toBe("timeout");
        expect(JSON.stringify(data)).not.toContain("private-marker");
    });

    it.each([
        [
            "wrapped",
            UpstreamError.fromProvider(429, {
                message: "Provider refused the request",
            }),
        ],
        [
            "plain",
            Object.assign(new Error("Provider refused the request"), {
                upstreamStatus: 429,
            }),
        ],
    ] as const)("keeps the original 429 on a %s upstream error", (_, error) => {
        expect(collectErrorData(502, error)).toMatchObject({
            upstreamStatus: 429,
            errorResponseCode: "BAD_GATEWAY",
            errorMessage: "rate_limited",
        });
    });

    it("distinguishes an Azure account block from prompt moderation", () => {
        const responseBody = JSON.stringify({
            error: {
                message:
                    "Your resource has been temporarily blocked for content policy reasons",
            },
        });
        expect(
            collectErrorData(
                502,
                UpstreamError.fromProvider(403, {
                    message: "Forbidden",
                    responseBody,
                }),
            ),
        ).toMatchObject({
            upstreamStatus: 403,
            errorMessage: "provider_account_blocked",
        });
        expect(
            collectErrorData(
                502,
                Object.assign(new Error("Forbidden"), {
                    upstreamStatus: 403,
                    responseBody,
                }),
            ),
        ).toMatchObject({ errorMessage: "provider_account_blocked" });
        expect(
            collectErrorData(
                422,
                new UpstreamError(422, {
                    message: "The prompt violates the content policy",
                }),
            ),
        ).toMatchObject({ errorMessage: "content_filtered" });
    });

    it("keeps a user image URL and the provider message out of analytics", () => {
        const error = new UserImageError(
            "Cannot download private-marker",
            "failed_to_download_image",
            new URL("https://private-marker.example/image"),
            429,
        );
        const data = collectErrorData(400, error);

        expect(data.errorResponseCode).toBe("failed_to_download_image");
        expect(data.upstreamStatus).toBeUndefined();
        expect(JSON.stringify(data)).not.toContain("private-marker");
    });

    it.each([
        ["overloaded", "internal error", { overloaded: true }],
        ["reset", "Durable Object reset", { durableObjectReset: true }],
        ["connection lost", "Network connection lost.", { retryable: true }],
        ["other", "RPC failed", {}],
    ])(
        "labels a coordination failure as %s without its text, for official models only",
        (label, message, flags) => {
            const error = new HTTPException(503, {
                message: "Generation coordination is unavailable",
                cause: Object.assign(
                    new Error(`${message} private-marker`),
                    flags,
                ),
            });

            const data = collectErrorData(503, error);
            expect(data.errorSource).toBe(label);
            expect(data.errorMessage).toBe(error.message);
            expect(JSON.stringify(data)).not.toContain("private-marker");

            // My Models would show the label to the owner as a hostname.
            const community = collectErrorData(503, error, true);
            expect(community).toEqual({ ...data, errorSource: undefined });
        },
    );

    it("falls back to the status-derived code when no errorCode is set", () => {
        const data = collectErrorData(500, new Error("boom"));

        expect(data.errorResponseCode).toBe("INTERNAL_ERROR");
    });
});
