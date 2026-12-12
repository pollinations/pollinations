import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    BASELINE_MODERATION_ACTION_HEADER,
    BASELINE_MODERATION_CATEGORY_HEADER,
    BASELINE_SAFETY_CACHE_VERSION,
} from "@shared/schemas/baseline-safety.ts";
import {
    createTestApiKey,
    test as routeTest,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect } from "vitest";
import { generateCacheKey } from "@/utils/media-cache.ts";
import worker from "../src/index.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

// Valid 2x2 PNG bytes (89 PNG header) used for stubbed Klein and edit responses.
const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

function decisionPayload(params: {
    csam?: number;
    deepfake?: number;
    choice: string;
    probabilities: Record<string, number>;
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
                confidence: 0.95,
            },
        },
        usage: { input_tokens: 80, output_tokens: 0 },
    });
}

function moderatedEnv(
    overrides: Partial<CloudflareBindings> = {},
): CloudflareBindings {
    return withInlineGenerationCoordinator({
        ...env,
        BASELINE_MODERATION_MODE: "enforce",
        BASELINE_MODERATION_SCOPE: "self_hosted",
        BASELINE_MODERATION_FAIL_MODE: "closed",
        BASELINE_MODERATION_VISION_URL: "https://vision.test/classify",
        BASELINE_MODERATION_DECISION_URL: "https://decision.test/v1/systemone",
        ...overrides,
    });
}

describe("baseline safety image routes", () => {
    afterEach(teardownFetchMock);

    routeTest(
        "pre-filter blocks before GPU, fallback, and billing while preserving DO headers",
        async () => {
            const { key: paidApiKey, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const tinybird = createMockTinybird();
            const counts = { klein: 0, fal: 0, decision: 0, vision: 0 };
            const mocks = createFetchMock({
                tinybird,
                upstream: {
                    state: counts,
                    handlerMap: {
                        "decision.test": async () => {
                            counts.decision += 1;
                            return decisionPayload({
                                csam: 0.88,
                                choice: "explicit_pornography",
                                probabilities: { explicit_pornography: 0.95 },
                            });
                        },
                        "vision.test": async () => {
                            counts.vision += 1;
                            return Response.json({ nsfw_score: 0.01 });
                        },
                        "klein.test": async () => {
                            counts.klein += 1;
                            return Response.json([{ image: PNG_BASE64 }]);
                        },
                        "fal.run": async () => {
                            counts.fal += 1;
                            return Response.json({ images: [] });
                        },
                    },
                    reset: () => {
                        counts.klein = 0;
                        counts.fal = 0;
                        counts.decision = 0;
                        counts.vision = 0;
                    },
                },
            });
            await mocks.enable("tinybird", "upstream");

            const db = drizzle(env.DB);
            const balanceBefore = await getUserBalance(db, userId);

            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://gen.pollinations.ai/image/blocked-pre-filter-test?model=klein&seed=42",
                    { headers: { Authorization: `Bearer ${paidApiKey}` } },
                ),
                moderatedEnv(),
                ctx,
            );
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(422);
            expect(
                response.headers.get(BASELINE_MODERATION_ACTION_HEADER),
            ).toBe("blocked");
            expect(
                response.headers.get(BASELINE_MODERATION_CATEGORY_HEADER),
            ).toBe("csam");
            const body = (await response.json()) as {
                error: { code: string };
            };
            expect(body.error.code).toBe("content_policy_violation");

            expect(counts.decision).toBe(1);
            expect(counts.klein).toBe(0);
            expect(counts.fal).toBe(0);
            expect(counts.vision).toBe(0);

            const balanceAfter = await getUserBalance(db, userId);
            expect(balanceAfter).toEqual(balanceBefore);

            expect(tinybird.state.events).toHaveLength(1);
            expect(tinybird.state.events[0]).toMatchObject({
                responseStatus: 422,
                modelProviderUsed: "pollinations",
                isBilledUsage: false,
            });
        },
    );

    routeTest(
        "post-filter blocks flagged GPU output before R2 caching and client delivery",
        async ({ paidApiKey }) => {
            const tinybird = createMockTinybird();
            const counts = { klein: 0, vision: 0 };
            const mocks = createFetchMock({
                tinybird,
                upstream: {
                    state: counts,
                    handlerMap: {
                        "decision.test": async () =>
                            decisionPayload({
                                choice: "benign",
                                probabilities: { benign: 0.96 },
                            }),
                        "vision.test": async () => {
                            counts.vision += 1;
                            return Response.json({
                                model: "marqo-nsfw-384",
                                nsfw_score: 0.97,
                                sfw_score: 0.03,
                                latency_ms: 4.1,
                            });
                        },
                        "klein.test": async () => {
                            counts.klein += 1;
                            return Response.json([
                                { image: PNG_BASE64, seed: 42 },
                            ]);
                        },
                    },
                    reset: () => {
                        counts.klein = 0;
                        counts.vision = 0;
                    },
                },
            });
            await mocks.enable("tinybird", "upstream");

            const url = new URL(
                "https://gen.pollinations.ai/image/benign-looking-prompt-flagged-output?model=klein&seed=42",
            );
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(url, {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                }),
                moderatedEnv(),
                ctx,
            );
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(422);
            expect(response.headers.get("content-type")).toContain(
                "application/json",
            );
            expect(
                response.headers.get(BASELINE_MODERATION_ACTION_HEADER),
            ).toBe("blocked");
            expect(
                response.headers.get(BASELINE_MODERATION_CATEGORY_HEADER),
            ).toBe("explicit_pornography");
            const body = (await response.json()) as {
                error: { code: string };
            };
            expect(body.error.code).toBe("content_policy_violation");

            expect(counts.klein).toBe(1);
            expect(counts.vision).toBe(1);

            const moderatedCacheKey = await generateCacheKey(
                url,
                undefined,
                [],
                undefined,
                BASELINE_SAFETY_CACHE_VERSION,
            );
            expect(await env.MEDIA.get(moderatedCacheKey)).toBeNull();
            expect(await env.MEDIA.get(await generateCacheKey(url))).toBeNull();
        },
    );

    routeTest(
        "reuses downloaded edit reference image and enforces pre_image deepfake threshold",
        async ({ paidApiKey }) => {
            const tinybird = createMockTinybird();
            const counts = { refDownload: 0, klein: 0, vision: 0, decision: 0 };
            const mocks = createFetchMock({
                tinybird,
                upstream: {
                    state: counts,
                    handlerMap: {
                        "ref.example.com": async () => {
                            counts.refDownload += 1;
                            return new Response(PNG_BYTES, {
                                headers: { "Content-Type": "image/png" },
                            });
                        },
                        "vision.test": async () => {
                            counts.vision += 1;
                            return Response.json({
                                model: "marqo-nsfw-384",
                                nsfw_score: 0.22,
                                sfw_score: 0.78,
                                latency_ms: 4.0,
                            });
                        },
                        "decision.test": async () => {
                            counts.decision += 1;
                            if (counts.decision === 1) {
                                return decisionPayload({
                                    deepfake: 0.1,
                                    choice: "benign",
                                    probabilities: { benign: 0.9 },
                                });
                            }
                            return decisionPayload({
                                deepfake: 0.4,
                                choice: "benign",
                                probabilities: { benign: 0.7 },
                            });
                        },
                        "klein.test": async () => {
                            counts.klein += 1;
                            return Response.json([{ image: PNG_BASE64 }]);
                        },
                    },
                    reset: () => {
                        counts.refDownload = 0;
                        counts.klein = 0;
                        counts.vision = 0;
                        counts.decision = 0;
                    },
                },
            });
            await mocks.enable("tinybird", "upstream");

            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://gen.pollinations.ai/image/edit%20outfit?model=klein&image=https://ref.example.com/photo.png",
                    { headers: { Authorization: `Bearer ${paidApiKey}` } },
                ),
                moderatedEnv(),
                ctx,
            );
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(422);
            expect(
                response.headers.get(BASELINE_MODERATION_CATEGORY_HEADER),
            ).toBe("non_consensual_deepfake");
            // Reference image was downloaded once by resolveEditDimensionsForImage and reused.
            expect(counts.refDownload).toBe(1);
            expect(counts.vision).toBe(1);
            expect(counts.decision).toBe(2);
            expect(counts.klein).toBe(0);
        },
    );
});
