import { env } from "cloudflare:test";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { modelInfoFromDefinition } from "@shared/registry/model-info.ts";
import {
    getModels,
    getRegistryModelDefinition,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CommunityModelRateLimiter } from "../src/durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../src/env.ts";
import { type FallbackCandidate, withModelFallback } from "../src/fallback.ts";
import { enforceModelRateLimit } from "../src/utils/model-rate-limit.ts";

// Capacity-constrained models use a lower cap instead of the 60 RPM floor.
const QUOTA_BOUND_MODELS = new Set([
    "inclusionai/ling-3.1-flash",
    ...TEXT_SERVICES["inclusionai/ling-3.1-flash"].fallbacks,
    "inferenceport-ai/lightning-image-turbo",
    "microsoft/mai-image-2.6-flash",
    ...IMAGE_SERVICES["microsoft/mai-image-2.6-flash"].fallbacks,
    "microsoft/mai-image-2.6",
    // Azure Global Standard currently allows 36 requests per minute per deployment.
    "microsoft/mai-image-2.7",
    "microsoft/mai-image-2.7-flash",
    "vllm-sr/d3",
]);

describe("model rate limiting", () => {
    it("caps Ling at 8 RPM and publishes its limit", async () => {
        const definition = TEXT_SERVICES["inclusionai/ling-3.1-flash"];
        expect(definition.perUserRpm).toBe(8);
        for (const fallback of getModels().filter((id) =>
            definition.fallbacks.includes(id),
        )) {
            expect(getRegistryModelDefinition(fallback).perUserRpm).toBe(8);
        }
        expect(
            modelInfoFromDefinition("inclusionai/ling-3.1-flash", definition)
                .per_user_rpm,
        ).toBe(8);
        const stub = env.COMMUNITY_MODEL_RATE_LIMITER.get(
            env.COMMUNITY_MODEL_RATE_LIMITER.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        for (let i = 0; i < 8; i++) {
            await expect(stub.check(definition.perUserRpm)).resolves.toEqual({
                allowed: true,
            });
        }
        await expect(stub.check(definition.perUserRpm)).resolves.toMatchObject({
            allowed: false,
        });
    });
    it("limits self-hosted and capacity-constrained image models", () => {
        expect(
            IMAGE_SERVICES["black-forest-labs/flux.1-schnell"].perUserRpm,
        ).toBe(60);
        expect(IMAGE_SERVICES["tongyi-mai/z-image-turbo"].perUserRpm).toBe(60);
        expect(
            IMAGE_SERVICES["black-forest-labs/flux.2-klein-4b"].perUserRpm,
        ).toBe(60);
        expect(IMAGE_SERVICES["lykon/dreamshaper-8-lcm"].perUserRpm).toBe(300);
        expect(IMAGE_SERVICES["microsoft/mai-image-2.6-flash"].perUserRpm).toBe(
            12,
        );
        expect(IMAGE_SERVICES["microsoft/mai-image-2.6"].perUserRpm).toBe(12);
        expect(IMAGE_SERVICES["microsoft/mai-image-2.7"].perUserRpm).toBe(12);
        expect(IMAGE_SERVICES["microsoft/mai-image-2.7-flash"].perUserRpm).toBe(
            12,
        );
    });

    it("keeps other configured catalog model limits at 60 RPM or higher", () => {
        for (const model of getModels()) {
            const limit = getRegistryModelDefinition(model).perUserRpm;
            if (limit != null && !QUOTA_BOUND_MODELS.has(model)) {
                expect(limit).toBeGreaterThanOrEqual(60);
            }
        }
    });

    it("publishes a catalog model's configured per-user RPM", () => {
        const definition: ModelDefinition = {
            aliases: [],
            provider: "test",
            perUserRpm: 0.5,
            publisher: "Test",
            category: "text",
            cost: {},
            priceMultiplier: 1,
            paidOnly: false,
            addedDate: 0,
            title: "Test",
        };

        expect(modelInfoFromDefinition("test", definition).per_user_rpm).toBe(
            0.5,
        );
    });

    it("enforces whole and fractional limits independently per object", async () => {
        const namespace = env.COMMUNITY_MODEL_RATE_LIMITER;
        const first = namespace.get(
            namespace.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const second = namespace.get(
            namespace.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;

        await expect(first.check(2)).resolves.toEqual({ allowed: true });
        await expect(first.check(2)).resolves.toEqual({ allowed: true });
        await expect(first.check(2)).resolves.toMatchObject({ allowed: false });
        await expect(second.check(0.5)).resolves.toEqual({ allowed: true });
        const blocked = await second.check(0.5);
        expect(blocked).toMatchObject({ allowed: false });
        if (!blocked.allowed) {
            expect(blocked.retryAfterSeconds).toBeGreaterThan(60);
        }
    });

    it("skips a limited model in a caller's list, with Retry-After only when its refusal answers", async () => {
        const userId = `list-limit-${crypto.randomUUID()}`;
        const candidates: Record<string, FallbackCandidate> = {
            limited: {
                id: "limited",
                definition: { perUserRpm: 1 } as ModelDefinition,
            },
            open: { id: "open", definition: {} as ModelDefinition },
        };
        const app = new Hono<Env>();
        app.get("/:models/:inList", async (c) => {
            c.set("auth", { requireUser: () => ({ id: userId }) } as never);
            const { result } = await withModelFallback(
                c.req
                    .param("models")
                    .split(",")
                    .map((id) => candidates[id]),
                async ({ id }) => id,
                [],
                (candidate) =>
                    enforceModelRateLimit(
                        c,
                        candidate,
                        c.req.param("inList") === "list",
                    ),
            );
            return c.text(result);
        });
        app.onError((error, c) => c.text(error.message, 429));
        const get = (path: string) => app.request(path, {}, env);

        expect(await (await get("/limited/list")).text()).toBe("limited");

        const skipped = await get("/limited,open/list");
        expect(await skipped.text()).toBe("open");
        expect(skipped.headers.get("Retry-After")).toBeNull();

        const refused = await get("/limited,limited/list");
        expect(refused.status).toBe(429);
        expect(refused.headers.get("Retry-After")).toMatch(/^\d+$/);

        // Outside a caller's list the limit still ends the request.
        const single = await get("/limited,open/single");
        expect(single.status).toBe(429);
        expect(single.headers.get("Retry-After")).toMatch(/^\d+$/);
    });

    it("does not refill an exhausted bucket when its limit changes", async () => {
        const stub = env.COMMUNITY_MODEL_RATE_LIMITER.get(
            env.COMMUNITY_MODEL_RATE_LIMITER.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;

        await expect(stub.check(2)).resolves.toEqual({ allowed: true });
        await expect(stub.check(2)).resolves.toEqual({ allowed: true });
        await expect(stub.check(1)).resolves.toMatchObject({ allowed: false });
    });
});
