import { afterEach, describe, expect, it, vi } from "vitest";
import {
    BEDROCK_GUARDRAIL_TIMEOUT_MS,
    checkShield,
    MAX_SHIELD_RESPONSE_BYTES,
} from "../src/utils/bedrock-guardrail.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

const CREDENTIALS = {
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    region: "us-east-1",
};

describe("checkShield hardening", () => {
    it("sets redirect: manual and timeout signal on signed Bedrock requests", async () => {
        let capturedRequest: Request | undefined;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            capturedRequest = input as Request;
            return Response.json({
                results: {
                    promptAttack: {
                        results: [
                            { category: "JAILBREAK", severityScore: 0.1 },
                            {
                                category: "PROMPT_INJECTION",
                                severityScore: 0.2,
                            },
                            { category: "PROMPT_LEAKAGE", severityScore: 0.0 },
                        ],
                    },
                    contentFilter: {
                        results: [
                            { category: "MISCONDUCT", severityScore: 0.1 },
                        ],
                    },
                },
                usage: {
                    promptAttack: { textUnits: 1 },
                    contentFilter: { textUnits: 1 },
                },
            });
        });

        const res = await checkShield(["hello"], CREDENTIALS);
        expect(res.blocked).toBe(false);
        expect(capturedRequest?.redirect).toBe("manual");
        expect(capturedRequest?.signal).toBeDefined();
        expect(BEDROCK_GUARDRAIL_TIMEOUT_MS).toBe(10_000);
    });

    it("rejects oversized inline check responses and cancels the body stream", async () => {
        let cancelled = false;
        const oversized = "x".repeat(MAX_SHIELD_RESPONSE_BYTES + 1024);
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(oversized));
                controller.close();
            },
            cancel() {
                cancelled = true;
            },
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(stream, { status: 200 }),
        );

        await expect(checkShield(["hello"], CREDENTIALS)).rejects.toThrow(
            `exceeded ${MAX_SHIELD_RESPONSE_BYTES} bytes`,
        );
        expect(cancelled).toBe(true);
    });
});
