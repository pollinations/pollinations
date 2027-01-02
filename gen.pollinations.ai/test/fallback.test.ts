import { env } from "cloudflare:test";
import { communityEndpointPrices } from "@shared/community-endpoints.ts";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import {
    getVisibleImageModels,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import {
    FALLBACK_TARGET_HEADER,
    MODEL_USED_HEADER,
} from "@shared/registry/usage-headers.ts";
import { describe, expect, it, vi } from "vitest";
import {
    attachFallbackTarget,
    type FallbackAttempt,
    type FallbackCandidate,
    fallbackCandidates,
    formatFallbackTarget,
    isNetworkFailure,
    isRetryableFallbackError,
    linkFallbackEntries,
    skipsModel,
    withModelFallback,
    withModelFallbackResponse,
} from "../src/fallback.ts";
import {
    requestedModelIds,
    resolveModelDefinition,
} from "../src/middleware/model.ts";
import {
    type GenerationModelEntry,
    getGenerationModelRegistry,
} from "../src/model-registry.ts";
import { UserImageError } from "../src/userImage.ts";

function registryEntry(
    id: string,
    fallbacks: string[] = [],
    rate = 1,
): GenerationModelEntry {
    const definition: ModelDefinition = {
        aliases: [],
        provider: "test",
        fallbacks,
        publisher: "Test",
        category: "text",
        cost: { completionTextTokens: rate },
        priceMultiplier: 1,
        paidOnly: false,
        addedDate: 0,
        title: id,
        inputModalities: ["text"],
        outputModalities: ["text"],
    };
    return {
        id,
        aliases: [],
        eventType: "generate.text",
        supportedEndpoints: ["/v1/chat/completions"],
        definition,
        info: {} as GenerationModelEntry["info"],
        visible: true,
    };
}

function communityEntry(
    id: string,
    ownerUserId: string,
    visibility: "private" | "public" = "public",
    hiddenAt: number | null = null,
    fallbacks: string[] = [],
    rate = 10,
    paidOnly = false,
): GenerationModelEntry {
    const entry = registryEntry(id, fallbacks, rate);
    entry.visible = visibility === "public" && hiddenAt === null;
    entry.definition.hidden = hiddenAt !== null;
    entry.communityEndpoint = {
        id,
        modelId: id,
        name: id,
        title: id,
        description: null,
        type: "proxy",
        ownerUserId,
        visibility,
        baseUrl: "https://example.com/v1/chat/completions",
        api: "chat_completions",
        upstreamModel: id,
        bearerTokenCiphertext: "test",
        modality: "text",
        inputModalities: ["text"],
        perUserRpm: null,
        paidOnly,
        imagePricing: "request",
        fallbacks,
        ...communityEndpointPrices({
            promptTextPrice: rate,
            completionTextPrice: rate,
        }),
    } as GenerationModelEntry["communityEndpoint"];
    return entry;
}

describe("registry fallback linking", () => {
    it("marks provider routes as hidden, fallback-only registry entries", () => {
        expect(IMAGE_SERVICES["tongyi-mai/z-image-turbo"].fallbacks).toContain(
            "tongyi-mai/z-image-turbo:fal",
        );
        expect(IMAGE_SERVICES["tongyi-mai/z-image-turbo:fal"]).toMatchObject({
            aliases: [],
            hidden: true,
            fallbackOnly: true,
            provider: "fal",
        });
        expect(getVisibleImageModels()).not.toContain(
            "tongyi-mai/z-image-turbo:fal",
        );
    });

    it("declares direct OpenAI fallbacks for every GPT Image model", () => {
        const pairs = [
            ["openai/gpt-image-1-mini", "openai/gpt-image-1-mini:openai"],
            ["openai/gpt-image-1.5", "openai/gpt-image-1.5:openai"],
            ["openai/gpt-image-2", "openai/gpt-image-2:openai"],
            ["openai/gpt-image-2.5-flare", "openai/gpt-image-2.5-flare:openai"],
            [
                "openai/gpt-image-2.5-sunburst",
                "openai/gpt-image-2.5-sunburst:openai",
            ],
        ] as const;

        for (const [primary, fallback] of pairs) {
            expect(IMAGE_SERVICES[primary].fallbacks).toEqual([fallback]);
            expect(IMAGE_SERVICES[fallback]).toMatchObject({
                aliases: [],
                hidden: true,
                fallbackOnly: true,
                provider: "openai",
            });
            expect(getVisibleImageModels()).not.toContain(fallback);
        }
    });

    it("isolates the wan-2.2-fast Replicate route as fallback-only behind Fal", () => {
        // Replicate 일반 400/422는 terminal (~48% errors_4xx, 2026-10-21
        // /models/status)이므로 failing route를 첫 시도에서 내리고 Fal이 base를 수행.
        expect(IMAGE_SERVICES["alibaba/wan-2.2-fast"]).toMatchObject({
            provider: "fal",
            fallbacks: ["alibaba/wan-2.2-fast:replicate"],
        });
        expect(IMAGE_SERVICES["alibaba/wan-2.2-fast:replicate"]).toMatchObject({
            aliases: [],
            hidden: true,
            fallbackOnly: true,
            provider: "replicate",
        });
        // No same-endpoint auto-retry: primary is already Fal.
        expect("alibaba/wan-2.2-fast:fal" in IMAGE_SERVICES).toBe(false);
        expect(getVisibleImageModels()).not.toContain(
            "alibaba/wan-2.2-fast:replicate",
        );
    });

    it("uses registry declarations without applying community price rules", () => {
        const primary = registryEntry("primary", ["target-alias", "target"]);
        const target = registryEntry("target", ["primary"], 10);
        target.aliases = ["target-alias"];
        target.visible = false;
        const entries = [primary, target];
        const byIdOrAlias = new Map<string, GenerationModelEntry>([
            [primary.id, primary],
            [target.id, target],
            [target.aliases[0], target],
        ]);

        linkFallbackEntries(entries, byIdOrAlias);

        // The target costs more than the primary and is hidden, but is still
        // linked: bundled fallbacks are maintained by us, while the caller keeps
        // the primary's quoted price. Alias duplication is collapsed and chains
        // stay depth 1.
        expect(primary.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "target",
        ]);
        expect(primary.fallbackEntries?.[0].fallbackEntries).toBeUndefined();
        expect(
            fallbackCandidates({
                resolved: primary.id,
                definition: primary.definition,
                fallbackEntries: primary.fallbackEntries,
            }).map((candidate) => candidate.id),
        ).toEqual(["primary", "target"]);
    });

    it("does not apply the community fallback cap to registry declarations", () => {
        const targetIds = ["one", "two", "three", "four"];
        const primary = registryEntry("primary", targetIds);
        const targets = targetIds.map((id) => registryEntry(id));
        const entries = [primary, ...targets];

        linkFallbackEntries(
            entries,
            new Map(entries.map((entry) => [entry.id, entry])),
        );

        expect(primary.fallbackEntries?.map((entry) => entry.id)).toEqual(
            targetIds,
        );
    });
    it("guards community declarations but trusts registry declarations", () => {
        const ownPrimary = communityEntry(
            "owner/primary",
            "owner",
            "public",
            null,
            ["owner/private", "other/private", "owner/disabled"],
            20,
        );

        const ownPrivate = communityEntry("owner/private", "owner", "private");
        const otherPrivate = communityEntry(
            "other/private",
            "other",
            "private",
        );
        const disabled = communityEntry(
            "owner/disabled",
            "owner",
            "public",
            Date.now(),
        );
        const registryPrimary = registryEntry("registry", [
            "public",
            "owner/private",
            "owner/disabled",
        ]);
        const publicTarget = communityEntry("public", "other");
        const entries = [
            ownPrimary,
            ownPrivate,
            otherPrivate,
            disabled,
            registryPrimary,
            publicTarget,
        ];
        const byId = new Map(entries.map((entry) => [entry.id, entry]));

        linkFallbackEntries(entries, byId);

        expect(ownPrimary.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "owner/private",
            "owner/disabled",
        ]);
        expect(
            registryPrimary.fallbackEntries?.map((entry) => entry.id),
        ).toEqual(["public", "owner/private", "owner/disabled"]);
    });

    it("keeps a paid-only target off a primary that takes quest credit", () => {
        const anyPollen = communityEntry("owner/any", "owner", "public", null, [
            "other/paid",
            "other/free",
        ]);
        const paidPrimary = communityEntry(
            "owner/paid",
            "owner",
            "public",
            null,
            ["other/paid", "other/free"],
            10,
            true,
        );
        const paidTarget = communityEntry(
            "other/paid",
            "other",
            "public",
            null,
            [],
            10,
            true,
        );
        const freeTarget = communityEntry("other/free", "other");
        const entries = [anyPollen, paidPrimary, paidTarget, freeTarget];

        linkFallbackEntries(entries, new Map(entries.map((e) => [e.id, e])));

        expect(anyPollen.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "other/free",
        ]);
        expect(paidPrimary.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "other/paid",
            "other/free",
        ]);
    });

    it("does not link an edits-capable image model to a generations-only target", () => {
        const primary = communityEntry(
            "owner/edit",
            "owner",
            "public",
            null,
            ["owner/gen-only"],
            0.02,
        );
        primary.eventType = "generate.image";
        primary.supportedEndpoints = [
            "/v1/images/generations",
            "/v1/images/edits",
            "/image/{prompt}",
        ];
        primary.communityEndpoint = {
            ...primary.communityEndpoint,
            modality: "image",
            imagePricing: "request",
            ...communityEndpointPrices({ completionImagePrice: 0.02 }),
        } as GenerationModelEntry["communityEndpoint"];

        const genOnly = communityEntry("owner/gen-only", "owner", "public");
        genOnly.eventType = "generate.image";
        genOnly.supportedEndpoints = [
            "/v1/images/generations",
            "/image/{prompt}",
        ];
        genOnly.communityEndpoint = {
            ...genOnly.communityEndpoint,
            modality: "image",
            imagePricing: "request",
            ...communityEndpointPrices({ completionImagePrice: 0.01 }),
        } as GenerationModelEntry["communityEndpoint"];

        const entries = [primary, genOnly];
        linkFallbackEntries(
            entries,
            new Map(entries.map((entry) => [entry.id, entry])),
        );

        expect(primary.fallbackEntries).toBeUndefined();
    });

    it("does not link community fallbacks across modalities", () => {
        const primary = communityEntry("owner/image", "owner", "public", null, [
            "owner/video",
        ]);
        primary.eventType = "generate.image";
        primary.communityEndpoint = {
            ...primary.communityEndpoint,
            modality: "image",
        } as GenerationModelEntry["communityEndpoint"];

        const target = communityEntry("owner/video", "owner");
        // Images and videos share the same event type, so the modality check is
        // what prevents a stale image fallback from routing into a video model.
        target.eventType = "generate.image";
        target.communityEndpoint = {
            ...target.communityEndpoint,
            modality: "video",
        } as GenerationModelEntry["communityEndpoint"];

        const entries = [primary, target];
        linkFallbackEntries(
            entries,
            new Map(entries.map((entry) => [entry.id, entry])),
        );

        expect(primary.fallbackEntries).toBeUndefined();
    });

    it("links community speech fallbacks only when they bill the same unit", () => {
        const speech = (
            id: string,
            speechPricing: "character" | "byte" | undefined,
            fallbacks: string[] = [],
        ) => {
            const entry = communityEntry(
                id,
                "owner",
                "public",
                null,
                fallbacks,
            );
            entry.communityEndpoint = {
                ...entry.communityEndpoint,
                modality: "speech",
                speechPricing,
                ...communityEndpointPrices({ completionAudioPrice: 10 }),
            } as GenerationModelEntry["communityEndpoint"];
            return entry;
        };
        const targets = ["owner/bytes", "owner/characters"];
        const perByte = speech("owner/byte-primary", "byte", targets);
        const perCharacter = speech(
            "owner/character-primary",
            "character",
            targets,
        );
        const entries = [
            perByte,
            perCharacter,
            speech("owner/bytes", "byte"),
            // A listing stored before the unit existed bills per character.
            speech("owner/characters", undefined),
        ];
        linkFallbackEntries(
            entries,
            new Map(entries.map((entry) => [entry.id, entry])),
        );

        expect(perByte.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "owner/bytes",
        ]);
        expect(perCharacter.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "owner/characters",
        ]);
    });

    describe("community primary falling back to a static registry target", () => {
        it("links a static target that costs no more than the primary", () => {
            const primary = communityEntry(
                "owner/primary",
                "owner",
                "public",
                null,
                ["static-cheap"],
                20,
            );
            const target = registryEntry("static-cheap", [], 20);
            const entries = [primary, target];

            linkFallbackEntries(
                entries,
                new Map(entries.map((entry) => [entry.id, entry])),
            );

            expect(primary.fallbackEntries?.map((entry) => entry.id)).toEqual([
                "static-cheap",
            ]);
        });

        it("rejects a static target that costs more than the primary", () => {
            const primary = communityEntry(
                "owner/primary",
                "owner",
                "public",
                null,
                ["static-expensive"],
                10,
            );
            const target = registryEntry("static-expensive", [], 20);
            const entries = [primary, target];

            linkFallbackEntries(
                entries,
                new Map(entries.map((entry) => [entry.id, entry])),
            );

            expect(primary.fallbackEntries).toBeUndefined();
        });

        it("rejects a static target in a different category", () => {
            const primary = communityEntry(
                "owner/primary",
                "owner",
                "public",
                null,
                ["static-image"],
                10,
            );
            const target = registryEntry("static-image", [], 10);
            target.definition.category = "image";
            const entries = [primary, target];

            linkFallbackEntries(
                entries,
                new Map(entries.map((entry) => [entry.id, entry])),
            );

            expect(primary.fallbackEntries).toBeUndefined();
        });

        it("links a safety model that chats, not one that only moderates", async () => {
            const registry = await getGenerationModelRegistry(env);
            const qwen = registry.resolve("qwen/qwen3guard-gen-8b");
            const guardrails = registry.resolve("amazon/bedrock-guardrails");
            if (!qwen || !guardrails) throw new Error("safety models missing");
            const primary = communityEntry(
                "owner/primary",
                "owner",
                "public",
                null,
                [guardrails.id, qwen.id],
                10,
                true,
            );
            Object.assign(primary.communityEndpoint ?? {}, {
                promptCachedPrice: 10,
                promptCacheWritePrice: 10,
            });
            linkFallbackEntries(
                [primary],
                new Map([qwen, guardrails].map((e) => [e.id, e])),
            );

            expect(primary.fallbackEntries?.map((e) => e.id)).toEqual([
                qwen.id,
            ]);
        });

        it("rejects a paid-only static target for a primary that takes quest credit", () => {
            const anyPollen = communityEntry(
                "owner/any",
                "owner",
                "public",
                null,
                ["static-paid"],
                10,
            );
            const paidPrimary = communityEntry(
                "owner/paid",
                "owner",
                "public",
                null,
                ["static-paid"],
                10,
                true,
            );
            const staticPaid = registryEntry("static-paid", [], 10);
            staticPaid.definition.paidOnly = true;
            const entries = [anyPollen, paidPrimary, staticPaid];

            linkFallbackEntries(
                entries,
                new Map(entries.map((entry) => [entry.id, entry])),
            );

            expect(anyPollen.fallbackEntries).toBeUndefined();
            expect(
                paidPrimary.fallbackEntries?.map((entry) => entry.id),
            ).toEqual(["static-paid"]);
        });

        it("rejects a static target that bills beyond its cheap base rate", () => {
            // The caller pays the primary's rates for the target's usage, so a
            // dearer variant, extra charges, other units or a cost above the
            // discounted price cost us the gap.
            const variant = registryEntry("static-variant", [], 5);
            variant.definition.costVariants = {
                long: { completionTextTokens: 20 },
            };
            const extras = registryEntry("static-extras", [], 5);
            extras.definition.billing = { adjustments: [] };
            const units = registryEntry("static-units", [], 1e-9);
            units.definition.priceUnits = {
                completionTextTokens: { unit: "megapixel", quantity: 1e6 },
            };
            const discounted = registryEntry("static-discounted", [], 12);
            discounted.definition.priceMultiplier = 0.5;
            // Enter must refuse what gen will not route, such as a model
            // without the /text endpoints every community text model serves.
            const chatOnly = registryEntry("static-chat-only", [], 5);
            chatOnly.definition.supportedEndpoints = ["/v1/chat/completions"];
            const primary = communityEntry(
                "owner/primary",
                "owner",
                "public",
                null,
                ["static-variant", "static-extras", "static-units"],
                10,
            );
            const second = communityEntry(
                "owner/second",
                "owner",
                "public",
                null,
                ["static-discounted", "static-chat-only"],
                10,
            );
            const entries = [
                primary,
                second,
                variant,
                extras,
                units,
                discounted,
                chatOnly,
            ];

            linkFallbackEntries(
                entries,
                new Map(entries.map((entry) => [entry.id, entry])),
            );

            expect(primary.fallbackEntries).toBeUndefined();
            expect(second.fallbackEntries).toBeUndefined();
        });
    });
});

describe("formatFallbackTarget", () => {
    it("formats the marker for index > 0", () => {
        expect(formatFallbackTarget(1)).toBe("config.targets[1]");
        expect(formatFallbackTarget(2)).toBe("config.targets[2]");
        expect(formatFallbackTarget(10)).toBe("config.targets[10]");
    });
});

describe("fallback response model attribution", () => {
    const publicId = "qwen/qwen-image-3";
    const backupId = "qwen/qwen-image-3:openrouter";
    const model = {
        resolved: publicId,
        definition: IMAGE_SERVICES[publicId],
        fallbackEntries: [
            {
                ...registryEntry(backupId),
                definition: IMAGE_SERVICES[backupId],
            },
        ],
    };

    it("preserves the primary handler's model header without adding a provider suffix", async () => {
        const response = await withModelFallbackResponse(
            model,
            async () =>
                new Response("ok", {
                    headers: { [MODEL_USED_HEADER]: publicId },
                }),
        );
        expect(response.headers.get(MODEL_USED_HEADER)).toBe(publicId);
        expect(response.headers.has(FALLBACK_TARGET_HEADER)).toBe(false);
    });

    it("keeps provider-qualified fallback IDs and per-attempt dispatch attribution", async () => {
        const attempts: FallbackAttempt[] = [];
        const response = await withModelFallbackResponse(
            model,
            async (candidate) => {
                if (candidate.id === publicId)
                    throw Object.assign(new Error("busy"), { status: 429 });
                return new Response("ok", {
                    headers: { [MODEL_USED_HEADER]: candidate.id },
                });
            },
            attempts,
        );
        expect(attempts.map((attempt) => attempt.candidate.id)).toEqual([
            publicId,
            backupId,
        ]);
        expect(response.headers.get(MODEL_USED_HEADER)).toBe(backupId);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            formatFallbackTarget(1),
        );
    });
});

describe("attachFallbackTarget", () => {
    it("stores the target marker without making it enumerable", () => {
        const completion = { id: "chatcmpl_test", model: "openai" };
        attachFallbackTarget(completion, 1);
        expect((completion as { fallbackTarget?: string }).fallbackTarget).toBe(
            "config.targets[1]",
        );
        expect(
            Object.prototype.propertyIsEnumerable.call(
                completion,
                "fallbackTarget",
            ),
        ).toBe(false);
        expect(JSON.stringify({ ...completion })).not.toContain(
            "fallbackTarget",
        );
    });

    it("leaves the primary response untouched", () => {
        const completion = { id: "chatcmpl_test" };
        attachFallbackTarget(completion, 0);
        expect(completion).not.toHaveProperty("fallbackTarget");
    });
});

/**
 * The single decision point every modality shares, so the cases that must never
 * fail over — and the ones that must — are pinned here rather than per handler.
 */
describe("isRetryableFallbackError", () => {
    // The text client remaps before throwing and keeps the raw status.
    const textFailure = (
        upstreamStatus: number,
        details?: unknown,
    ): Error & { status: number; upstreamStatus: number; details?: unknown } =>
        Object.assign(new Error(`${upstreamStatus} upstream`), {
            status: upstreamStatus === 429 ? 502 : upstreamStatus,
            upstreamStatus,
            details,
        });

    it("fails over on a rate-limited or broken upstream", () => {
        expect(isRetryableFallbackError(textFailure(429))).toBe(true);
        expect(isRetryableFallbackError(textFailure(503))).toBe(true);
        expect(isRetryableFallbackError(textFailure(524))).toBe(true);
        expect(isRetryableFallbackError(textFailure(599))).toBe(true);
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(500, { message: "down" }),
            ),
        ).toBe(true);
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(402, { message: "no quota" }),
            ),
        ).toBe(true);
    });

    it("fails over when the provider rejects our egress region", () => {
        const region = UpstreamError.fromProvider(400, {
            message: "User location is not supported for the API use.",
        });
        expect(isRetryableFallbackError(region)).toBe(true);
        // An ordinary caller 400 still does not fail over.
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(400, { message: "Invalid voice" }),
            ),
        ).toBe(false);
    });

    it("uses the wrapper status for a malformed successful response", () => {
        expect(
            isRetryableFallbackError(
                Object.assign(new Error("upstream returned no output"), {
                    status: 502,
                    upstreamStatus: 200,
                }),
            ),
        ).toBe(true);
    });

    it("falls back when Portkey's per-attempt timeout expires", () => {
        expect(
            isRetryableFallbackError(
                textFailure(408, {
                    error: {
                        message:
                            "Request exceeded the timeout sent in the request: 290000ms",
                        type: "timeout_error",
                        param: null,
                        code: null,
                    },
                }),
            ),
        ).toBe(true);
        expect(isRetryableFallbackError(textFailure(408))).toBe(true);
    });

    it("does not fail over on caller errors", () => {
        for (const [status, upstreamStatus] of [
            [400, 500],
            [422, 403],
        ]) {
            expect(
                isRetryableFallbackError(
                    Object.assign(new Error("Provider returned error"), {
                        status,
                        upstreamStatus,
                    }),
                ),
            ).toBe(false);
        }
        expect(isRetryableFallbackError(textFailure(400))).toBe(false);
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(422, { message: "bad input" }),
            ),
        ).toBe(false);
    });

    // Verified against staging: a community endpoint whose host is unreachable
    // never reaches the provider, so the gateway answers for it — with a 400,
    // which is otherwise the one status that must not fail over.
    it("fails over when the gateway could not reach the endpoint at all", () => {
        // The text client attaches the parsed body...
        expect(
            isRetryableFallbackError(
                textFailure(400, {
                    status: "failure",
                    message: "Invalid custom host",
                }),
            ),
        ).toBe(true);
        // ...the image client keeps the raw string.
        const rawBody = Object.assign(new Error("400 Invalid custom host"), {
            status: 400,
            upstreamStatus: 400,
            responseBody: JSON.stringify({
                status: "failure",
                message: "Invalid custom host",
            }),
        });
        expect(isRetryableFallbackError(rawBody)).toBe(true);
    });

    it("still refuses a provider's own 400 proxied through the gateway", () => {
        // Same status and same hop, told apart only by the envelope: a proxied
        // provider error keeps its `error` key, so retrying it elsewhere would
        // fail identically.
        expect(
            isRetryableFallbackError(
                textFailure(400, {
                    error: { message: "openai error: Invalid model or alias" },
                }),
            ),
        ).toBe(false);
    });

    it("does not shop a content-policy refusal to a laxer endpoint", () => {
        expect(
            isRetryableFallbackError(
                textFailure(403, {
                    error: {
                        message:
                            "Gemini blocked the request: PROHIBITED_CONTENT",
                    },
                }),
            ),
        ).toBe(false);
        expect(
            isRetryableFallbackError(
                textFailure(500, {
                    error: { message: "content policy violation" },
                }),
            ),
        ).toBe(false);
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(502, {
                    message: "upstream failed",
                    responseBody: JSON.stringify({
                        detail: "flagged as sensitive",
                    }),
                }),
            ),
        ).toBe(false);
    });

    it("fails over when the provider blocked our account, not the prompt", () => {
        // Azure suspends the whole deployment and says "content policy" while
        // doing it; a sibling endpoint still serves, so this must retry.
        expect(
            isRetryableFallbackError(
                textFailure(500, {
                    error: {
                        message:
                            "Your resource has been temporarily blocked for content policy reasons",
                    },
                }),
            ),
        ).toBe(true);
    });

    it("recognizes Workerd failures without a valid HTTP status", () => {
        for (const field of ["status", "upstreamStatus"]) {
            for (const value of [
                undefined,
                null,
                "400",
                0,
                NaN,
                Infinity,
                400.5,
                600,
            ]) {
                expect(
                    isNetworkFailure(
                        Object.assign(new Error("Network connection lost."), {
                            [field]: value,
                        }),
                    ),
                ).toBe(true);
            }
            expect(
                isNetworkFailure(
                    Object.assign(new Error("Network connection lost."), {
                        [field]: 400,
                    }),
                ),
            ).toBe(false);
        }
    });

    it("fails over on a network-level failure but not on our own bugs", () => {
        expect(isRetryableFallbackError(new TypeError("fetch failed"))).toBe(
            true,
        );
        expect(
            isRetryableFallbackError(new Error("Network connection lost.")),
        ).toBe(true);
        expect(
            isRetryableFallbackError(new Error("connection handler failed")),
        ).toBe(false);
        expect(
            isRetryableFallbackError(
                new Error("Network connection lost. Invalid payload"),
            ),
        ).toBe(false);
        expect(
            isRetryableFallbackError(
                UpstreamError.fromProvider(400, {
                    message: "Network connection lost.",
                }),
            ),
        ).toBe(false);
        expect(
            isRetryableFallbackError(
                new TypeError("Cannot read properties of undefined"),
            ),
        ).toBe(false);
        expect(isRetryableFallbackError(new Error("misconfigured"))).toBe(
            false,
        );
        expect(isRetryableFallbackError("not an error")).toBe(false);
    });
});

describe("withModelFallback", () => {
    const candidate = (id: string): FallbackCandidate => ({ id });
    const rateLimited = () =>
        Object.assign(new Error("429 upstream"), {
            status: 502,
            upstreamStatus: 429,
        });

    /** How the ordered trace reads, with ! on a terminal failure. */
    const seen = (attempts: FallbackAttempt[]) =>
        attempts.map((attempt) =>
            attempt.settled && attempt.error
                ? `${attempt.candidate.id}!`
                : attempt.candidate.id,
        );

    it.each([429, 503])(
        "routes Sound Effects v2 to fal only for an upstream 429 (got %s)",
        async (status) => {
            const id = "elevenlabs/eleven-text-to-sound-v2";
            const primary = await resolveModelDefinition(
                id,
                "generate.audio",
                env,
            );
            expect(primary.definition.provider).toBe("elevenlabs");
            const candidates = fallbackCandidates(primary);
            const error = Object.assign(
                new Error("upstream rejected request"),
                {
                    status: status === 429 ? 502 : status,
                    upstreamStatus: status,
                },
            );
            const attempts: FallbackAttempt[] = [];
            const result = withModelFallback(
                candidates,
                async (candidate) => {
                    if (candidate.id === id) throw error;
                    return candidate.definition?.provider;
                },
                attempts,
            );

            if (status === 429) {
                await expect(result).resolves.toMatchObject({
                    result: "fal",
                    index: 1,
                });
                expect(seen(attempts)).toEqual([id, `${id}:fal`]);
            } else {
                await expect(result).rejects.toBe(error);
                expect(seen(attempts)).toEqual([`${id}!`]);
            }
        },
    );

    it("reports every failure, marking the one that ended the request", async () => {
        const attempts: FallbackAttempt[] = [];
        const attempt = vi.fn(async () => {
            throw rateLimited();
        });

        await expect(
            withModelFallback(
                [candidate("primary"), candidate("second"), candidate("third")],
                attempt,
                attempts,
            ),
        ).rejects.toThrow("429 upstream");

        // Three calls, three failures reported. Tracking treats the final
        // element as the request outcome and emits the earlier two separately.
        expect(attempt).toHaveBeenCalledTimes(3);
        expect(seen(attempts)).toEqual(["primary", "second", "third!"]);
    });

    it("reports the only model tried when it is the one that failed", async () => {
        const attempts: FallbackAttempt[] = [];
        const attempt = vi.fn(async () => {
            throw rateLimited();
        });

        await expect(
            withModelFallback([candidate("primary")], attempt, attempts),
        ).rejects.toThrow("429 upstream");

        // The overwhelmingly common shape: no fallbacks declared. The failure
        // is terminal, so it is named but produces no row of its own.
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(seen(attempts)).toEqual(["primary!"]);
    });

    it("stops the chain on a caller error and reports it as terminal", async () => {
        const attempts: FallbackAttempt[] = [];
        const badRequest = Object.assign(new Error("400 upstream"), {
            status: 400,
            upstreamStatus: 400,
        });

        await expect(
            withModelFallback(
                [candidate("primary"), candidate("second")],
                async () => {
                    throw badRequest;
                },
                attempts,
            ),
        ).rejects.toThrow("400 upstream");

        // Nothing was moved on from, but the 400 still came from a named
        // model, and that name is the only thing the response cannot carry.
        expect(seen(attempts)).toEqual(["primary!"]);
    });

    // Production 2026-12-14: Azure blocked GPT-6.1 Terra with a 403, Bedrock
    // rejected the request with a 400, and direct OpenAI was never tried.
    const blocked = UpstreamError.fromProvider(403, {
        message:
            "Your resource has been temporarily blocked for content policy reasons",
    });
    const aws = registryEntry("aws");
    aws.definition.fallbackOnly = true;
    const rejected = UpstreamError.fromProvider(400, {
        message: "Unsupported parameter",
    });

    it("moves past an internal route's 400 once the primary broke", async () => {
        const attempts: FallbackAttempt[] = [];
        const result = await withModelFallback(
            [candidate("primary"), aws, candidate("openai")],
            async (c) => {
                if (c.id === "primary") throw blocked;
                if (c.id === "aws") throw rejected;
                return c.id;
            },
            attempts,
        );
        expect(result).toMatchObject({ result: "openai", index: 2 });
        expect(seen(attempts)).toEqual(["primary", "aws", "openai"]);
    });

    // Production 2026-12-20: a Seedance 2.5 Flash edit failed on Vercel because
    // ByteDance rejected a reference image, and the caller saw only the
    // OpenRouter route's refusal.
    it("keeps the first failure's provider error when a fallback ends the request", async () => {
        const seedance = registryEntry("bytedance/seedance-2.5-flash");
        seedance.definition.provider = "vercel";
        const openrouter = registryEntry(
            "bytedance/seedance-2.5-flash:openrouter",
        );
        openrouter.definition.fallbackOnly = true;
        const vercel = UpstreamError.fromProvider(502, {
            message:
                "Vercel Seedance generation failed: expected the aspect ratio to be between 0.39 and 2.50, but received image with aspect ratio: 2.64",
        });
        const refusal = UpstreamError.fromProvider(400, {
            message:
                "bytedance/seedance-2.5-flash on OpenRouter cannot select task_type=edit.",
        });

        const failure = await withModelFallback(
            [seedance, openrouter],
            async (c) => {
                throw c === seedance ? vercel : refusal;
            },
        ).catch((error) => error);

        expect(failure).toBeInstanceOf(UpstreamError);
        expect(failure).toMatchObject({ status: 400, upstreamStatus: 400 });
        expect(failure.message).toBe(
            "bytedance/seedance-2.5-flash on OpenRouter cannot select task_type=edit. First attempt (bytedance/seedance-2.5-flash via vercel) failed with 502: Vercel Seedance generation failed: expected the aspect ratio to be between 0.39 and 2.50, but received image with aspect ratio: 2.64",
        );
        // The provider's own error object is left as it was.
        expect(refusal.message).toBe(
            "bytedance/seedance-2.5-flash on OpenRouter cannot select task_type=edit.",
        );
    });

    const providerError = (error: object) => JSON.stringify({ error });
    it.each([
        ["an empty body", "", 502],
        [
            "OpenRouter's generic message",
            providerError({ message: "Provider returned error", code: 400 }),
            502,
        ],
        [
            "a value below the minimum",
            providerError({
                message: "Invalid 'temperature': integer below minimum value.",
            }),
            400,
        ],
        [
            "a limit above the maximum",
            providerError({
                message:
                    "max_tokens must be at least 1 and at most 4096, got 8192",
            }),
            400,
        ],
        [
            "an unreadable image nested in OpenRouter metadata",
            providerError({
                message: "Provider returned error",
                metadata: { raw: "cannot identify image file" },
            }),
            400,
        ],
        ["a body without a known message field", '{"detail":"bad size"}', 400],
    ])(
        "answers an internal route's 400 with %s after the primary broke",
        async (_reason, body, status) => {
            // Both client shapes: media handlers, then the text client.
            const upstream = await ensureUpstreamOk(
                new Response(body, { status: 400 }),
                "https://provider.example/generate",
            ).catch((error) => error);
            const text = Object.assign(new Error("400 Bad Request"), {
                status: 400,
                upstreamStatus: 400,
                responseBody: body,
            });
            for (const error of [upstream, text]) {
                const failure = await withModelFallback(
                    [candidate("primary"), aws],
                    async (c) => {
                        throw c.id === "primary" ? blocked : error;
                    },
                ).catch((thrown) => thrown);
                expect(failure).toMatchObject({ status, upstreamStatus: 400 });
                expect(error.status).toBe(400);
            }
        },
    );

    it("keeps an unexplained 400 when the primary itself rejected the request", async () => {
        const failure = await withModelFallback([aws], async () => {
            throw UpstreamError.fromProvider(400, { responseBody: "" });
        }).catch((thrown) => thrown);
        expect(failure.status).toBe(400);
    });

    it("does not reveal a first failure that was not an HTTP error", async () => {
        const failure = await withModelFallback(
            [candidate("primary"), aws],
            async (c) => {
                if (c.id === "primary") {
                    throw Object.assign(new Error("https://internal/x"), {
                        status: 503,
                    });
                }
                throw rejected;
            },
        ).catch((error) => error);
        expect(failure.message).toBe(
            "Unsupported parameter. First attempt (primary) failed",
        );
    });

    it.each([
        {
            reason: "a caller-listed model's 400",
            second: candidate("alternate"),
            error: rejected,
        },
        {
            reason: "an Azure content_filter code without a detailed message",
            second: aws,
            error: UpstreamError.fromProvider(400, {
                responseBody: '{"error":{"code":"content_filter"}}',
            }),
        },
        {
            reason: "a moderation refusal",
            second: aws,
            error: UpstreamError.fromProvider(400, {
                message: "content_policy_violation",
            }),
        },
        {
            reason: "a provider 400 classified as a policy refusal",
            second: aws,
            error: new UpstreamError(422, {
                upstreamStatus: 400,
                message: "Provider returned error",
            }),
        },
        {
            reason: "the caller's image host returns 400",
            second: aws,
            error: new UserImageError(
                "Couldn't download the reference image",
                "failed_to_download_image",
                new URL("https://images.example.com/reference.png"),
                400,
            ),
        },
        {
            reason: "a billed completion that exhausted its token limit",
            second: aws,
            error: new UpstreamError(400, {
                errorCode: "output_token_limit_exceeded",
                billedUsage: { completionTextTokens: 16 },
            }),
        },
    ])(
        "stops after $reason even if the primary broke",
        async ({ second, error }) => {
            const attempts: FallbackAttempt[] = [];
            const thrown = await withModelFallback(
                [candidate("primary"), second, candidate("third")],
                async (c) => {
                    if (c.id === "primary") throw blocked;
                    if (c.id === second.id) throw error;
                    return c.id;
                },
                attempts,
            ).catch((failure) => failure);
            // The second model's error answers, with the primary's appended.
            expect(Object.getPrototypeOf(thrown)).toBe(
                Object.getPrototypeOf(error),
            );
            expect({ ...thrown }).toEqual({ ...error });
            expect(thrown.message.startsWith(error.message)).toBe(true);
            expect(thrown.message).toContain(
                `First attempt (primary) failed with 403: ${blocked.message}`,
            );
            expect(seen(attempts)).toEqual(["primary", `${second.id}!`]);
        },
    );

    it("supports a route-specific fallback policy", async () => {
        const attempt = vi.fn(async () => "served");
        attempt.mockRejectedValueOnce(
            UpstreamError.fromProvider(524, { message: "ambiguous timeout" }),
        );
        const shouldFallback = vi.fn(() => false);

        await expect(
            withModelFallback(
                [candidate("primary"), candidate("second")],
                attempt,
                undefined,
                undefined,
                shouldFallback,
            ),
        ).rejects.toThrow("ambiguous timeout");

        expect(attempt).toHaveBeenCalledOnce();
        expect(shouldFallback).toHaveBeenCalledOnce();
    });

    it("tries the next model for any upstream 5xx", async () => {
        const primary = registryEntry("primary", ["second"]);
        const second = registryEntry("second");
        primary.fallbackEntries = [second];
        const candidates = fallbackCandidates({
            resolved: primary.id,
            definition: primary.definition,
            fallbackEntries: primary.fallbackEntries,
        });
        const attempt = vi.fn(async () => "served");
        attempt.mockRejectedValueOnce(
            UpstreamError.fromProvider(524, { message: "gateway timeout" }),
        );

        await expect(withModelFallback(candidates, attempt)).resolves.toEqual({
            result: "served",
            candidate: expect.objectContaining({ id: "second" }),
            index: 1,
        });
        expect(attempt).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["a publisher's declared backup", "community/primary", 1],
        ["a model the caller listed", "community/primary,second", 2],
    ])(
        "after a residency mismatch, %s: requested %s, %s attempts",
        async (_name, requested, attempts) => {
            const primary = communityEntry("community/primary", "owner");
            const candidates = fallbackCandidates({
                requested,
                resolved: primary.id,
                definition: primary.definition,
                communityEndpoint: primary.communityEndpoint,
                fallbackEntries: [registryEntry("second")],
            });
            const attempt = vi.fn(async () => "served");
            attempt.mockRejectedValueOnce(
                Object.assign(new Error("Region not allowed"), {
                    status: 502,
                    details: { error: { code: "data_residency_mismatch" } },
                }),
            );
            await withModelFallback(candidates, attempt).catch(() => {});
            expect(attempt).toHaveBeenCalledTimes(attempts);
        },
    );

    it("reports the failed and serving attempts in order", async () => {
        const attempts: FallbackAttempt[] = [];
        const attempt = vi
            .fn<(c: FallbackCandidate) => Promise<string>>()
            .mockRejectedValueOnce(rateLimited())
            .mockResolvedValueOnce("served");

        const {
            result,
            candidate: served,
            index,
        } = await withModelFallback(
            [candidate("primary"), candidate("second"), candidate("third")],
            attempt,
            attempts,
        );

        expect(result).toBe("served");
        expect(served.id).toBe("second");
        expect(index).toBe(1);
        expect(seen(attempts)).toEqual(["primary", "second"]);
        expect(attempt).toHaveBeenCalledTimes(2);
    });

    it("preserves an upstream failure when a later candidate is blocked locally", async () => {
        const attempts: FallbackAttempt[] = [];
        const attempt = vi.fn(async () => {
            throw rateLimited();
        });
        const beforeAttempt = vi.fn(async (current: FallbackCandidate) => {
            if (current.id === "second") throw new Error("local limit");
        });

        await expect(
            withModelFallback(
                [candidate("primary"), candidate("second")],
                attempt,
                attempts,
                beforeAttempt,
            ),
        ).rejects.toThrow("local limit");

        expect(attempt).toHaveBeenCalledTimes(1);
        // The real provider failure remains unsettled and therefore gets its
        // own row; the local gate called no provider and is not added.
        expect(seen(attempts)).toEqual(["primary"]);
    });

    it("skips a model the caller can't afford and ends on the last one that ran", async () => {
        const attempts: FallbackAttempt[] = [];
        const attempt = vi.fn(async () => {
            throw rateLimited();
        });
        const beforeAttempt = vi.fn(async (current: FallbackCandidate) => {
            if (current.id !== "primary") {
                throw new PaymentRequiredError(
                    "INSUFFICIENT_BALANCE",
                    `${current.id} costs too much`,
                    "https://enter.pollinations.ai/top-up",
                );
            }
        });

        await expect(
            withModelFallback(
                [candidate("primary"), candidate("second"), candidate("third")],
                attempt,
                attempts,
                beforeAttempt,
            ),
        ).rejects.toThrow("429 upstream");
        expect(seen(attempts)).toEqual(["primary!"]);

        // With nothing run, the first refusal answers.
        await expect(
            withModelFallback(
                [candidate("second"), candidate("third")],
                attempt,
                [],
                beforeAttempt,
            ),
        ).rejects.toThrow("second costs too much");
        expect(attempt).toHaveBeenCalledTimes(1);
    });

    it("skips a model whose own limit refused it and answers with the first refusal when none ran", async () => {
        const answeredBy: string[] = [];
        const beforeAttempt = vi.fn(async (current: FallbackCandidate) => {
            if (current.id === "third" || current.id === "broken") return;
            throw skipsModel(
                new UpstreamError(429, {
                    message: `Per-user limit exceeded for ${current.id}`,
                    errorCode: "community_model_rate_limit",
                }),
                () => answeredBy.push(current.id),
            );
        });
        const attempt = vi.fn(async (current: FallbackCandidate) => {
            if (current.id === "broken") throw rateLimited();
            return current.id;
        });
        const run = (...ids: string[]) =>
            withModelFallback(ids.map(candidate), attempt, [], beforeAttempt);

        await expect(run("primary", "second", "third")).resolves.toMatchObject({
            result: "third",
            index: 2,
        });
        expect(answeredBy).toEqual([]);

        // A model that ran answers with its own failure, not a skipped limit.
        await expect(run("primary", "broken")).rejects.toThrow("429 upstream");
        expect(answeredBy).toEqual([]);

        await expect(run("primary", "second")).rejects.toThrow(
            "Per-user limit exceeded for primary",
        );
        expect(answeredBy).toEqual(["primary"]);
    });
});

describe("withModelFallbackResponse", () => {
    it("marks a response served by the shared fallback loop", async () => {
        const primary = registryEntry("primary", ["target"]);
        const target = registryEntry("target");
        primary.fallbackEntries = [target];
        const beforeAttempt = vi.fn(
            async (_candidate: FallbackCandidate) => {},
        );

        const attempts: FallbackAttempt[] = [];
        const response = await withModelFallbackResponse(
            {
                resolved: primary.id,
                definition: primary.definition,
                fallbackEntries: primary.fallbackEntries,
            },
            async (candidate) => {
                if (candidate.id === "primary") {
                    throw Object.assign(new Error("rate limited"), {
                        status: 429,
                    });
                }
                return Response.json({ model: candidate.id });
            },
            attempts,
            beforeAttempt,
        );

        expect(attempts.at(-1)?.candidate.entry?.id).toBe("target");
        expect(
            beforeAttempt.mock.calls.map(([candidate]) => candidate.id),
        ).toEqual(["primary", "target"]);
        expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
            "config.targets[1]",
        );
        await expect(response.json()).resolves.toEqual({ model: "target" });
    });
});

describe("caller-listed model chains", () => {
    it("does not expand a listed alternative's configured fallbacks", async () => {
        const model = await resolveModelDefinition(
            "openai-fast,perplexity/sonar",
            "generate.text",
            env,
        );
        expect(fallbackCandidates(model).map((entry) => entry.id)).toEqual([
            "openai/gpt-5-nano",
            "perplexity/sonar",
        ]);
    });
    it("splits and trims without removing repeats", () => {
        expect(requestedModelIds("openai")).toEqual(["openai"]);
        expect(requestedModelIds(" openai , openai-fast ,openai")).toEqual([
            "openai",
            "openai-fast",
            "openai",
        ]);
    });

    it("rejects a list longer than the attempt cap", () => {
        expect(() => requestedModelIds("a,b,c,d,e")).toThrowError(
            /at most 4 are tried/,
        );
    });

    it("replaces the primary model's configured fallbacks", async () => {
        const model = await resolveModelDefinition(
            "perplexity/sonar,openai-fast",
            "generate.text",
            env,
        );

        expect(model.resolved).toBe("perplexity/sonar");
        expect(model.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "openai/gpt-5-nano",
        ]);
    });

    it("preserves repeated models even when named by different aliases", async () => {
        const model = await resolveModelDefinition(
            "openai-fast,gpt-5-nano,openai",
            "generate.text",
            env,
        );

        expect(model.resolved).toBe("openai/gpt-5-nano");
        expect(model.fallbackEntries?.map((entry) => entry.id)).toEqual([
            "openai/gpt-5-nano",
            "openai/gpt-5.4-nano",
        ]);
    });

    it("keeps provider routes for a key limited to the public model", async () => {
        const registry = await getGenerationModelRegistry(env);
        const entry = registry
            .visibleEntries()
            .find(
                (entry) =>
                    entry.eventType === "generate.text" &&
                    !entry.definition.supportedEndpoints &&
                    entry.fallbackEntries?.length,
            );
        expect(entry).toBeDefined();
        if (!entry) throw new Error("Missing model with configured fallbacks");
        const model = await resolveModelDefinition(
            entry.id,
            "generate.text",
            env,
            undefined,
            undefined,
            (candidate) => candidate.id === entry.id,
        );
        expect(model.fallbackEntries).toEqual(entry.fallbackEntries);
    });

    it("tries repeated entries separately without inserting configured routes", async () => {
        const model = await resolveModelDefinition(
            "perplexity/sonar,perplexity/sonar,openai-fast",
            "generate.text",
            env,
        );
        const attempted: string[] = [];
        const { index } = await withModelFallback(
            fallbackCandidates(model),
            async (candidate) => {
                attempted.push(candidate.id);
                if (attempted.length < 3)
                    throw Object.assign(new Error("Unavailable"), {
                        status: 503,
                    });
                return "ok";
            },
        );
        expect(attempted).toEqual([
            "perplexity/sonar",
            "perplexity/sonar",
            "openai/gpt-5-nano",
        ]);
        expect(index).toBe(2);
    });

    it("treats a trailing comma as one model with its configured fallbacks", async () => {
        const registry = await getGenerationModelRegistry(env);
        const entry = registry
            .visibleEntries()
            .find(
                (entry) =>
                    entry.eventType === "generate.text" &&
                    !entry.definition.supportedEndpoints &&
                    entry.fallbackEntries?.length,
            );
        if (!entry) throw new Error("Missing model with configured fallbacks");

        const model = await resolveModelDefinition(
            `${entry.id},`,
            "generate.text",
            env,
        );
        expect(model.requested).toBe(entry.id);
        expect(model.fallbackEntries).toEqual(entry.fallbackEntries);
    });

    it("skips listed models the key may not use, the first one too", async () => {
        const model = await resolveModelDefinition(
            "perplexity/sonar,openai-fast,openai",
            "generate.text",
            env,
            undefined,
            undefined,
            (entry) => entry.id !== "perplexity/sonar",
        );
        expect(model.requested).toBe("perplexity/sonar,openai-fast,openai");
        expect(fallbackCandidates(model).map(({ id }) => id)).toEqual([
            "openai/gpt-5-nano",
            "openai/gpt-5.4-nano",
        ]);

        // With no model allowed, the first stays to answer with the 403.
        const refused = await resolveModelDefinition(
            "perplexity/sonar,openai-fast",
            "generate.text",
            env,
            undefined,
            undefined,
            () => false,
        );
        expect(fallbackCandidates(refused).map(({ id }) => id)).toEqual([
            "perplexity/sonar",
        ]);
    });

    it("keeps the string the caller sent so a chain gets its own cache key", async () => {
        const chain = await resolveModelDefinition(
            "openai-fast,openai",
            "generate.text",
            env,
        );

        expect(chain.requested).toBe("openai-fast,openai");
        expect(chain.resolved).toBe("openai/gpt-5-nano");
    });

    it("holds every listed model to the endpoint it was called on", async () => {
        await expect(
            resolveModelDefinition("openai-fast,flux", "generate.text", env),
        ).rejects.toThrowError(/is a image model/);
    });

    it.each(["flux,hyper3d/rodin-2.5", "hyper3d/rodin-2.5,flux"])(
        "rejects mixed output categories in %s",
        async (models) => {
            await expect(
                resolveModelDefinition(
                    models,
                    "generate.image",
                    env,
                    undefined,
                    "/v1/responses",
                ),
            ).rejects.toThrowError(/same model category/);
        },
    );
});
