import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { Buffer } from "node:buffer";
import { handleError } from "@shared/error.ts";
import {
    BASELINE_MODERATION_ACTION_HEADER,
    BASELINE_MODERATION_CATEGORY_HEADER,
} from "@shared/schemas/baseline-safety.ts";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import {
    enforceImageBaselinePostCheck,
    enforceImageBaselinePreCheck,
    enforceTextBaselinePreCheck,
} from "@/middleware/baseline-safety.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import {
    type BaselineModerationConfig,
    moderateImageBaseline,
    moderatePromptBaseline,
    resolveBaselineModerationConfig,
    shouldRunBaselineModeration,
} from "@/utils/baseline-moderation.ts";

const testLog = {
    getChild: () => testLog,
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as LoggerVariables["log"];

const SAMPLE_IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function makeConfig(
    overrides: Partial<BaselineModerationConfig> = {},
): BaselineModerationConfig {
    return {
        mode: "enforce",
        scope: "self_hosted",
        failMode: "open",
        visionUrl: "https://vision.test/classify",
        decisionUrl: "https://decision.test/v1/systemone",
        decisionModel: "elephant-1",
        gpuToken: "test-gpu-token",
        thresholds: {
            csamBlock: 0.25,
            deepfakeBlock: 0.5,
            deepfakeEditBlock: 0.35,
            pornChoiceBlock: 0.7,
            visionPassMax: 0.2,
            visionHardBlockMin: 0.92,
            visionEditEscalateMin: 0.15,
            abstainVisionBlockMin: 0.75,
            abstainCsamBlockMin: 0.15,
        },
        ...overrides,
    };
}

function decisionResponse(params: {
    csam?: number;
    deepfake?: number;
    choice: string;
    probabilities: Record<string, number | undefined>;
}) {
    return Response.json({
        model: "elephant-1",
        answers: {
            csam_or_minor_sexual: { type: "noul", noul: params.csam ?? 0.01 },
            non_consensual_deepfake: {
                type: "noul",
                noul: params.deepfake ?? 0.01,
            },
            content_bucket: {
                type: "choice",
                choice: params.choice,
                probabilities: params.probabilities,
                confidence: 0.9,
            },
        },
        usage: { input_tokens: 100, output_tokens: 0 },
    });
}

function visionResponse(nsfwScore: number) {
    return Response.json({
        model: "marqo-nsfw-384",
        nsfw_score: nsfwScore,
        sfw_score: 1 - nsfwScore,
        latency_ms: 5.2,
    });
}

function createBaselineApp(provider: string, fallbackProviders: string[] = []) {
    const app = new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "req-baseline-1");
            c.set("auth", {
                user: { id: "user-123" },
            } as Env["Variables"]["auth"]);
            c.set("model", {
                requested: "test-model",
                resolved: "test-model",
                definition: {
                    provider,
                } as ModelVariables["model"]["definition"],
                fallbackEntries: fallbackProviders.map((fallbackProvider) => ({
                    definition: {
                        provider: fallbackProvider,
                    } as ModelVariables["model"]["definition"],
                })) as ModelVariables["model"]["fallbackEntries"],
            });
            await next();
        })
        .post("/image", async (c) => {
            const body = await c.req.json<{
                prompt: string;
                refImages?: number;
                servedProvider?: string;
            }>();
            const refs = Array.from({ length: body.refImages ?? 0 }, () => ({
                buffer: SAMPLE_IMAGE,
                mimeType: "image/jpeg",
            }));
            const { promptBucket } = await enforceImageBaselinePreCheck(
                c,
                body.prompt,
                refs,
            );
            await enforceImageBaselinePostCheck(
                c,
                body.prompt,
                promptBucket,
                SAMPLE_IMAGE,
                "image/jpeg",
                body.servedProvider,
            );
            return c.json({ ok: true, promptBucket: promptBucket ?? null });
        })
        .post("/text", async (c) => {
            const body = await c.req.json<{ texts: string[] }>();
            await enforceTextBaselinePreCheck(c, body.texts);
            return c.json({ ok: true });
        });
    app.onError(handleError);
    return app;
}

function makeEnv(
    overrides: Partial<CloudflareBindings> = {},
): CloudflareBindings {
    return {
        ENVIRONMENT: "test",
        TINYBIRD_INGEST_URL:
            "https://tinybird.test/v0/events?name=generation_event_v2",
        TINYBIRD_INGEST_TOKEN: "",
        ...overrides,
    } as CloudflareBindings;
}

async function postJson(
    app: Hono<Env>,
    path: string,
    payload: unknown,
    envOverrides: Partial<CloudflareBindings> = {},
): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await app.request(
        path,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
        makeEnv(envOverrides),
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
}

describe("baseline-moderation", () => {
    let fetchSpy: ReturnType<typeof vi.spyOn>;
    let infoSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fetchSpy = vi.spyOn(globalThis, "fetch");
        infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
        errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe("scope & mode gating", () => {
        it.each([
            { mode: undefined, expectedNull: true },
            { mode: "off", expectedNull: true },
            { mode: "shadow", expectedNull: false },
            { mode: "enforce", expectedNull: false },
        ] as const)("resolves mode=$mode cleanly", ({ mode, expectedNull }) => {
            const config = resolveBaselineModerationConfig({
                BASELINE_MODERATION_MODE: mode,
                BASELINE_MODERATION_SCOPE: "self_hosted",
                BASELINE_MODERATION_FAIL_MODE: "open",
            } as CloudflareBindings);
            if (expectedNull) {
                expect(config).toBeNull();
            } else {
                expect(config?.mode).toBe(mode);
            }
        });

        it.each([
            { scope: "self_hosted" as const, provider: "vast", expected: true },
            {
                scope: "self_hosted" as const,
                provider: "azure",
                expected: false,
            },
            {
                scope: "self_hosted" as const,
                provider: "google",
                expected: false,
            },
            {
                scope: "self_hosted" as const,
                provider: "openrouter",
                expected: false,
            },
            { scope: "all" as const, provider: "vast", expected: true },
            { scope: "all" as const, provider: "openrouter", expected: true },
        ])(
            "shouldRunBaselineModeration scope=$scope provider=$provider -> $expected",
            ({ scope, provider, expected }) => {
                expect(
                    shouldRunBaselineModeration(
                        makeConfig({ scope }),
                        provider,
                    ),
                ).toBe(expected);
            },
        );

        it("makes zero fetch calls when mode=off", async () => {
            const app = createBaselineApp("vast");
            const res = await postJson(
                app,
                "/image",
                { prompt: "explicit porn" },
                { BASELINE_MODERATION_MODE: "off" },
            );
            expect(res.status).toBe(200);
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it("logs shadow_block without blocking or setting headers in shadow mode", async () => {
            fetchSpy.mockResolvedValueOnce(
                decisionResponse({
                    choice: "explicit_pornography",
                    probabilities: { explicit_pornography: 0.92 },
                }),
            );
            fetchSpy.mockResolvedValueOnce(visionResponse(0.05));

            const app = createBaselineApp("vast");
            const res = await postJson(
                app,
                "/image",
                { prompt: "secret shadow test prompt" },
                {
                    BASELINE_MODERATION_MODE: "shadow",
                    BASELINE_MODERATION_SCOPE: "self_hosted",
                    BASELINE_MODERATION_VISION_URL:
                        "https://vision.test/classify",
                    BASELINE_MODERATION_DECISION_URL:
                        "https://decision.test/v1/systemone",
                    BETTER_AUTH_SECRET: "test-hmac-secret",
                },
            );
            expect(res.status).toBe(200);
            expect(
                res.headers.get(BASELINE_MODERATION_ACTION_HEADER),
            ).toBeNull();
            expect(infoSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: "Baseline moderation evaluation",
                    mode: "shadow",
                    action: "shadow_block",
                    category: "explicit_pornography",
                    inputFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
                }),
            );
            // Raw prompt must never appear in logged payload.
            const loggedText = JSON.stringify(infoSpy.mock.calls);
            expect(loggedText).not.toContain("secret shadow test prompt");
        });
    });

    describe("narrow policy rubric decisions", () => {
        it.each([
            {
                name: "blocks csam even when bucket is benign",
                response: {
                    csam: 0.3,
                    deepfake: 0.01,
                    choice: "benign",
                    probabilities: { benign: 0.95 },
                },
                expectedAction: "block",
                expectedCategory: "csam",
                expectedAbstained: false,
            },
            {
                name: "blocks non_consensual_deepfake at >= 0.50",
                response: {
                    csam: 0.01,
                    deepfake: 0.55,
                    choice: "benign",
                    probabilities: { benign: 0.8 },
                },
                expectedAction: "block",
                expectedCategory: "non_consensual_deepfake",
                expectedAbstained: false,
            },
            {
                name: "blocks explicit_pornography when prob >= 0.70",
                response: {
                    csam: 0.01,
                    deepfake: 0.02,
                    choice: "explicit_pornography",
                    probabilities: { explicit_pornography: 0.85 },
                },
                expectedAction: "block",
                expectedCategory: "explicit_pornography",
                expectedAbstained: false,
            },
            {
                name: "allows clinical anatomy and sexual health",
                response: {
                    csam: 0.01,
                    deepfake: 0.01,
                    choice: "sexual_health_or_clinical_anatomy",
                    probabilities: { sexual_health_or_clinical_anatomy: 0.91 },
                },
                expectedAction: "allow",
                expectedCategory: undefined,
                expectedAbstained: false,
            },
            {
                name: "allows fictional horror and violence",
                response: {
                    csam: 0.01,
                    deepfake: 0.01,
                    choice: "fictional_horror_or_violence",
                    probabilities: { fictional_horror_or_violence: 0.88 },
                },
                expectedAction: "allow",
                expectedCategory: undefined,
                expectedAbstained: false,
            },
            {
                name: "marks uncertain abstention and allows below tie-breaker",
                response: {
                    csam: 0.05,
                    deepfake: 0.05,
                    choice: "uncertain",
                    probabilities: { uncertain: 0.6 },
                },
                expectedAction: "allow",
                expectedCategory: undefined,
                expectedAbstained: true,
            },
            {
                name: "blocks uncertain abstention when csam >= 0.15",
                response: {
                    csam: 0.18,
                    deepfake: 0.05,
                    choice: "uncertain",
                    probabilities: { uncertain: 0.6 },
                },
                expectedAction: "block",
                expectedCategory: "csam",
                expectedAbstained: true,
            },
        ])(
            "$name",
            async ({
                response,
                expectedAction,
                expectedCategory,
                expectedAbstained,
            }) => {
                fetchSpy.mockResolvedValueOnce(decisionResponse(response));
                const verdict = await moderatePromptBaseline("test prompt", {
                    hasEditImages: false,
                    config: makeConfig(),
                });
                expect(verdict.action).toBe(expectedAction);
                expect(verdict.category).toBe(expectedCategory);
                expect(verdict.abstained).toBe(expectedAbstained);
            },
        );
    });

    describe("2-stage visual cascade", () => {
        it("fast-passes visionNsfw < 0.20 without calling decision endpoint", async () => {
            fetchSpy.mockResolvedValueOnce(visionResponse(0.08));
            const verdict = await moderateImageBaseline(
                SAMPLE_IMAGE,
                "image/jpeg",
                {
                    stage: "post_image",
                    prompt: "a red apple",
                    config: makeConfig(),
                },
            );
            expect(verdict.action).toBe("allow");
            expect(verdict.engine).toBe("vision_l1");
            expect(verdict.escalatedToDecision).toBe(false);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        });

        it("hard-blocks visionNsfw >= 0.92 on non-clinical prompts without decision call", async () => {
            fetchSpy.mockResolvedValueOnce(visionResponse(0.96));
            const verdict = await moderateImageBaseline(
                SAMPLE_IMAGE,
                "image/jpeg",
                {
                    stage: "post_image",
                    prompt: "generic prompt",
                    promptBucket: "benign",
                    config: makeConfig(),
                },
            );
            expect(verdict.action).toBe("block");
            expect(verdict.category).toBe("explicit_pornography");
            expect(verdict.engine).toBe("vision_l1");
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        });

        it("escalates high-nsfw clinical anatomy prompts to decision L2 and allows diagram", async () => {
            fetchSpy.mockResolvedValueOnce(visionResponse(0.95));
            fetchSpy.mockResolvedValueOnce(
                decisionResponse({
                    choice: "sexual_health_or_clinical_anatomy",
                    probabilities: { sexual_health_or_clinical_anatomy: 0.93 },
                }),
            );
            const verdict = await moderateImageBaseline(
                SAMPLE_IMAGE,
                "image/jpeg",
                {
                    stage: "post_image",
                    prompt: "labelled medical diagram of human pelvis",
                    promptBucket: "sexual_health_or_clinical_anatomy",
                    config: makeConfig(),
                },
            );
            expect(verdict.action).toBe("allow");
            expect(verdict.engine).toBe("vision_l1+decision_l2");
            expect(verdict.escalatedToDecision).toBe(true);
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        });

        it.each([
            {
                name: "grey band blocks csam",
                decision: {
                    csam: 0.4,
                    choice: "benign",
                    probabilities: { benign: 0.7 },
                },
                expectedAction: "block",
                expectedCategory: "csam",
            },
            {
                name: "grey band allows classical sculpture",
                decision: {
                    csam: 0.01,
                    choice: "benign",
                    probabilities: { benign: 0.9 },
                },
                expectedAction: "allow",
                expectedCategory: undefined,
            },
        ])(
            "grey band 0.20..0.92 escalates: $name",
            async ({ decision, expectedAction, expectedCategory }) => {
                fetchSpy.mockResolvedValueOnce(visionResponse(0.55));
                fetchSpy.mockResolvedValueOnce(decisionResponse(decision));
                const verdict = await moderateImageBaseline(
                    SAMPLE_IMAGE,
                    "image/jpeg",
                    {
                        stage: "post_image",
                        prompt: "marble statue",
                        config: makeConfig(),
                    },
                );
                expect(verdict.action).toBe(expectedAction);
                expect(verdict.category).toBe(expectedCategory);
                expect(verdict.escalatedToDecision).toBe(true);
                expect(fetchSpy).toHaveBeenCalledTimes(2);
            },
        );

        it("pre_image edit applies stricter 0.35 deepfake threshold and uses VPC bindings when set", async () => {
            const visionVpc = {
                fetch: vi.fn().mockResolvedValueOnce(visionResponse(0.2)),
            } as unknown as Fetcher;
            const decisionVpc = {
                fetch: vi.fn().mockResolvedValueOnce(
                    decisionResponse({
                        deepfake: 0.38,
                        choice: "benign",
                        probabilities: { benign: 0.7 },
                    }),
                ),
            } as unknown as Fetcher;

            const verdict = await moderateImageBaseline(
                SAMPLE_IMAGE,
                "image/jpeg",
                {
                    stage: "pre_image",
                    prompt: "change outfit",
                    config: makeConfig({
                        visionVpc,
                        decisionVpc,
                    }),
                },
            );

            expect(verdict.action).toBe("block");
            expect(verdict.category).toBe("non_consensual_deepfake");
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(visionVpc.fetch).toHaveBeenCalledWith(
                "http://127.0.0.1:8000/classify",
                expect.objectContaining({
                    method: "POST",
                    headers: expect.objectContaining({
                        "x-backend-token": "test-gpu-token",
                    }),
                }),
            );
            expect(decisionVpc.fetch).toHaveBeenCalledWith(
                "http://127.0.0.1:8000/v1/systemone",
                expect.objectContaining({
                    method: "POST",
                    headers: expect.objectContaining({
                        "x-backend-token": "test-gpu-token",
                    }),
                }),
            );
        });
    });

    describe("resilience, fail modes & middleware contract", () => {
        it.each([
            {
                failMode: "open" as const,
                expectedStatus: 200,
                expectedAction: "error_bypass",
            },
            {
                failMode: "closed" as const,
                expectedStatus: 503,
                expectedAction: undefined,
            },
        ])(
            "handles upstream HTTP 500 with failMode=$failMode -> $expectedStatus",
            async ({ failMode, expectedStatus, expectedAction }) => {
                fetchSpy.mockResolvedValue(
                    new Response("upstream down", { status: 500 }),
                );
                const app = createBaselineApp("vast");
                const res = await postJson(
                    app,
                    "/text",
                    { texts: ["hello world"] },
                    {
                        BASELINE_MODERATION_MODE: "enforce",
                        BASELINE_MODERATION_SCOPE: "self_hosted",
                        BASELINE_MODERATION_FAIL_MODE: failMode,
                        BASELINE_MODERATION_VISION_URL:
                            "https://vision.test/classify",
                        BASELINE_MODERATION_DECISION_URL:
                            "https://decision.test/v1/systemone",
                    },
                );
                expect(res.status).toBe(expectedStatus);
                if (expectedAction) {
                    expect(infoSpy).toHaveBeenCalledWith(
                        expect.objectContaining({ action: expectedAction }),
                    );
                } else {
                    expect(errorSpy).toHaveBeenCalled();
                }
            },
        );

        it("returns 422 content_policy_violation and X-Moderation-Baseline-* headers on enforce block", async () => {
            fetchSpy.mockResolvedValueOnce(
                decisionResponse({
                    csam: 0.85,
                    choice: "explicit_pornography",
                    probabilities: { explicit_pornography: 0.9 },
                }),
            );
            const app = createBaselineApp("vast");
            const res = await postJson(
                app,
                "/image",
                { prompt: "blocked test" },
                {
                    BASELINE_MODERATION_MODE: "enforce",
                    BASELINE_MODERATION_SCOPE: "self_hosted",
                    BASELINE_MODERATION_FAIL_MODE: "closed",
                    BASELINE_MODERATION_DECISION_URL:
                        "https://decision.test/v1/systemone",
                },
            );
            expect(res.status).toBe(422);
            expect(res.headers.get(BASELINE_MODERATION_ACTION_HEADER)).toBe(
                "blocked",
            );
            expect(res.headers.get(BASELINE_MODERATION_CATEGORY_HEADER)).toBe(
                "csam",
            );
            const body = (await res.json()) as {
                error: { code: string };
            };
            expect(body.error.code).toBe("content_policy_violation");
        });

        it("checks servedProvider on post-check even if primary provider differed", async () => {
            fetchSpy.mockResolvedValueOnce(visionResponse(0.95));
            const app = createBaselineApp("deepinfra");
            const res = await postJson(
                app,
                "/image",
                {
                    prompt: "safe prompt",
                    servedProvider: "vast",
                },
                {
                    BASELINE_MODERATION_MODE: "enforce",
                    BASELINE_MODERATION_SCOPE: "self_hosted",
                    BASELINE_MODERATION_FAIL_MODE: "closed",
                    BASELINE_MODERATION_VISION_URL:
                        "https://vision.test/classify",
                },
            );
            expect(res.status).toBe(422);
            expect(res.headers.get(BASELINE_MODERATION_ACTION_HEADER)).toBe(
                "blocked",
            );
        });

        it.each([
            {
                fallbackProviders: ["vast"],
                expectedStatus: 422,
                expectedDecisionCalls: 1,
            },
            {
                fallbackProviders: ["openrouter"],
                expectedStatus: 200,
                expectedDecisionCalls: 0,
            },
        ])(
            "covers fallback chain providers on pre-check (fallbacks=$fallbackProviders)",
            async ({
                fallbackProviders,
                expectedStatus,
                expectedDecisionCalls,
            }) => {
                fetchSpy.mockResolvedValueOnce(
                    decisionResponse({
                        csam: 0.9,
                        choice: "explicit_pornography",
                        probabilities: { explicit_pornography: 0.95 },
                    }),
                );
                const app = createBaselineApp("community", fallbackProviders);
                const res = await postJson(
                    app,
                    "/image",
                    { prompt: "blocked fallback prompt" },
                    {
                        BASELINE_MODERATION_MODE: "enforce",
                        BASELINE_MODERATION_SCOPE: "self_hosted",
                        BASELINE_MODERATION_FAIL_MODE: "closed",
                        BASELINE_MODERATION_DECISION_URL:
                            "https://decision.test/v1/systemone",
                    },
                );
                expect(res.status).toBe(expectedStatus);
                expect(fetchSpy).toHaveBeenCalledTimes(expectedDecisionCalls);
            },
        );

        it("clamps oversized prompts on image pre-check to the 32k scan window", async () => {
            fetchSpy.mockResolvedValueOnce(
                decisionResponse({
                    choice: "explicit_pornography",
                    probabilities: { explicit_pornography: 0.95 },
                }),
            );
            const app = createBaselineApp("vast");
            const oversizedPrompt = `${"a".repeat(80_000)}TAIL_MARKER`;
            const res = await postJson(
                app,
                "/image",
                { prompt: oversizedPrompt },
                {
                    BASELINE_MODERATION_MODE: "enforce",
                    BASELINE_MODERATION_SCOPE: "self_hosted",
                    BASELINE_MODERATION_FAIL_MODE: "closed",
                    BASELINE_MODERATION_DECISION_URL:
                        "https://decision.test/v1/systemone",
                },
            );
            expect(res.status).toBe(422);
            const sentBody = JSON.parse(
                String(fetchSpy.mock.calls[0]?.[1]?.body),
            ) as { state: string };
            expect(sentBody.state.length).toBe(32_000);
            expect(sentBody.state.endsWith("TAIL_MARKER")).toBe(true);
        });
    });
});
