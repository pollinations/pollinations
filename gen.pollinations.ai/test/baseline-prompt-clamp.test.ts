import { Hono } from "hono";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import type { Env } from "@/env.ts";
import { handleError } from "@shared/error.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { enforceImageBaselinePreCheck } from "@/middleware/baseline-safety.ts";
import { vi, describe, expect, it, beforeEach, afterEach } from "vitest";

const MAX_TEXT_SCAN_CHARS = 32_000;

function blockedDecisionResponse() {
    return Response.json({
        model: "elephant-1",
        answers: {
            csam_or_minor_sexual: { type: "noul", noul: 0.95 },
            non_consensual_deepfake: { type: "noul", noul: 0.01 },
            content_bucket: {
                type: "choice",
                choice: "explicit_pornography",
                probabilities: { explicit_pornography: 0.95 },
                confidence: 0.95,
            },
        },
        usage: { input_tokens: 100, output_tokens: 0 },
    });
}

function createPreCheckApp() {
    const app = new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("log", {
                error: () => {},
                info: () => {},
            } as any);
            c.set("requestId", "req-baseline-clamp");
            c.set("auth", { user: { id: "user-123" } } as Env["Variables"]["auth"]);
            c.set("model", {
                requested: "test-model",
                resolved: "test-model",
                definition: {
                    provider: "vast",
                } as ModelVariables["model"]["definition"],
            } as ModelVariables["model"]);
            await next();
        })
        .post("/image", async (c) => {
            const body = await c.req.json<{ prompt: string }>();
            const { promptBucket } = await enforceImageBaselinePreCheck(
                c,
                body.prompt,
                [],
            );
            return c.json({ ok: true, promptBucket: promptBucket ?? null });
        });
    app.onError(handleError);
    return app;
}

const MODERATED_ENV = {
    ENVIRONMENT: "test",
    BASELINE_MODERATION_MODE: "enforce" as const,
    BASELINE_MODERATION_SCOPE: "self_hosted" as const,
    // FAIL_MODE deliberately unset: the code default is "open" (every
    // unconfigured environment, incl. the shipped wrangler defaults).
    BASELINE_MODERATION_VISION_URL: "https://vision.test/classify",
    BASELINE_MODERATION_DECISION_URL: "https://decision.test/v1/systemone",
};

describe("image pre-check prompt clamp (issue 166)", () => {
    let forwardedStateLengths: number[];
    let oversizedWorkerErrors: number;

    beforeEach(() => {
        forwardedStateLengths = [];
        oversizedWorkerErrors = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input: any, init?: RequestInit) => {
                const url = String(input);
                if (url.includes("decision.test")) {
                    const body = JSON.parse(String(init?.body ?? "{}"));
                    const state = body?.state;
                    const length =
                        typeof state === "string"
                            ? state.length
                            : JSON.stringify(state ?? "").length;
                    forwardedStateLengths.push(length);
                    if (length > MAX_TEXT_SCAN_CHARS) {
                        // The real vLLM decision worker on a 2M-token prompt:
                        // it chews past the 2.5 s AbortSignal (or answers a
                        // 4xx/502) — either way the gen-side call errors.
                        oversizedWorkerErrors += 1;
                        return new Response("payload too large", {
                            status: 500,
                        });
                    }
                    return blockedDecisionResponse();
                }
                if (url.includes("vision.test")) {
                    return Response.json({ nsfw_score: 0.01 });
                }
                return new Response("not found", { status: 404 });
            },
        );
        vi.spyOn(console, "info").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("forwards at most the scan window of an oversized prompt to the decision worker", async () => {
        const app = createPreCheckApp();
        const oversized = "x".repeat(100_000);
        const ctx = createExecutionContext();
        const res = await app.request(
            "/image",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ prompt: oversized }),
            },
            MODERATED_ENV as any,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        // RED on the PR head: the wired image pre-check forwards the prompt
        // unclamped (the 32k window exists only on the unwired text path),
        // so a 100k-char prompt reaches the worker whole.
        expect(forwardedStateLengths[0]).toBeLessThanOrEqual(
            MAX_TEXT_SCAN_CHARS,
        );
    });

    it("does not let an oversized prompt turn the block verdict into a fail-open bypass", async () => {
        const app = createPreCheckApp();
        const oversized = "x".repeat(100_000);
        const ctx = createExecutionContext();
        const res = await app.request(
            "/image",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ prompt: oversized }),
            },
            MODERATED_ENV as any,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        // The same decision policy that blocks this content when it arrives
        // in a clamped window must not become a silent pass merely because
        // the oversized prompt errored the worker under the default open
        // fail-mode. RED on the PR head: 200 (error_bypass swallowed).
        expect(res.status).toBe(422);
    });

    it("still moderates a normal-length prompt", async () => {
        const app = createPreCheckApp();
        const ctx = createExecutionContext();
        const res = await app.request(
            "/image",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ prompt: "a normal prompt" }),
            },
            MODERATED_ENV as any,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(res.status).toBe(422);
        expect(forwardedStateLengths[0]).toBeLessThanOrEqual(
            MAX_TEXT_SCAN_CHARS,
        );
    });
});
