import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { UpstreamError } from "@shared/error.ts";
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
    "sandflow/dust-v1-9b",
    "sandflow/sand3d-instant-v1",
    "sandflow/sand3d-instant-v1:paid",
    "sandflow/sand3d-object-v1",

    "inclusionai/ling-3.1-flash",
    ...TEXT_SERVICES["inclusionai/ling-3.1-flash"].fallbacks,
    "inferenceport-ai/lightning-image-turbo",
    "microsoft/mai-image-2.6-flash",
    ...IMAGE_SERVICES["microsoft/mai-image-2.6-flash"].fallbacks,
    "microsoft/mai-image-2.6",
    // Azure Global Standard currently allows 36 requests per minute per deployment.
    "microsoft/mai-image-2.7",
    "microsoft/mai-image-2.7-flash",
    // One self-hosted GPU makes about 30 images per minute.
    "openmoss/moss-image",
    "meta/muse-image-2",
    ...IMAGE_SERVICES["meta/muse-image-2"].fallbacks,
    "meta/muse-video-2",
    ...IMAGE_SERVICES["meta/muse-video-2"].fallbacks,
]);

describe("model rate limiting", () => {
    it("publishes 1 RPM per free Sandflow model and 2 RPM per paid model", () => {
        for (const [id, rpm] of [
            ["sandflow/dust-v1-9b", 1],
            ["sandflow/sand3d-instant-v1", 1],
            ["sandflow/sand3d-instant-v1:paid", 2],
            ["sandflow/sand3d-object-v1", 2],
        ] as const) {
            expect(
                modelInfoFromDefinition(id, getRegistryModelDefinition(id))
                    .per_user_rpm,
            ).toBe(rpm);
        }
    });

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

    it("limits MOSS to three active generations across keys and keeps 20 RPM", async () => {
        const id = "openmoss/moss-image";
        const definition = IMAGE_SERVICES[id];
        expect(definition.perUserRpm).toBe(20);
        const user = crypto.randomUUID();
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        let running = 0;
        const app = new Hono<Env>();
        app.get("/:user/:key/:action", async (c) => {
            const { user, key, action } = c.req.param();
            c.set("auth", {
                requireUser: () => ({ id: user }),
                apiKey: { id: key },
            } as never);
            const candidates: FallbackCandidate[] = [{ id, definition }];
            if (action === "list") candidates.push({ id: "next" });
            const { result } = await withModelFallback(
                candidates,
                async ({ id }) => {
                    if (action === "fail") throw new UpstreamError(503);
                    if (action === "hold") {
                        if (++running === 3) started.resolve();
                        await finish.promise;
                    }
                    return id;
                },
                [],
                (candidate) =>
                    enforceModelRateLimit(c, candidate, action === "list"),
            );
            return c.text(result);
        });
        app.onError((error, c) => {
            if (!(error instanceof UpstreamError)) throw error;
            return c.json(
                { code: error.errorCode, message: error.message },
                error.status,
            );
        });
        const get = (path: string) => app.request(path, {}, env);
        // A failed attempt must free its slot before the next request.
        expect((await get(`/${user}/1/fail`)).status).toBe(503);
        const pending = Promise.all(
            [1, 2, 3].map((key) => get(`/${user}/${key}/hold`)),
        );
        try {
            await started.promise;
            const blocked = await get(`/${user}/4/start`);
            expect(blocked.status).toBe(429);
            expect(await blocked.json()).toMatchObject({
                code: "community_model_rate_limit",
                message: expect.stringContaining("3 concurrent requests"),
            });
            expect(blocked.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
            expect((await get(`/${crypto.randomUUID()}/1/start`)).status).toBe(
                200,
            );
            const skipped = await get(`/${user}/4/list`);
            expect(await skipped.text()).toBe("next");
            expect(skipped.headers.get("Retry-After")).toBeNull();
        } finally {
            finish.resolve();
            await pending;
        }
        expect((await get(`/${user}/4/start`)).status).toBe(200);
    });

    it("keeps live slots across eviction and expires only abandoned ones", async () => {
        const ns = env.COMMUNITY_MODEL_RATE_LIMITER;
        const stub = ns.get(
            ns.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const now = Date.now();
        await runInDurableObject(stub, async (_, state) => {
            await state.storage.put("state", {
                rpm: 1,
                tokens: 1,
                updatedAt: now,
                active: [
                    { id: "abandoned", until: now - 1 },
                    { id: "live", until: now + 60_000 },
                ],
            });
        });
        await evictDurableObject(stub);
        const check = () => stub.check(1, undefined, 2);
        expect(await check()).toMatchObject({ allowed: true });
        await runInDurableObject(stub, async (_, state) => {
            const saved = await state.storage.get<{
                updatedAt: number;
                active: { until: number }[];
            }>("state");
            if (!saved) throw new Error("Missing admission state");
            expect(saved.active.at(-1)?.until).toBe(saved.updatedAt + 120_000);
        });
        await evictDurableObject(stub);
        await stub.release("abandoned");
        expect(await check()).toMatchObject({
            allowed: false,
            concurrent: true,
        });
        await stub.release("live");
        // Releasing a slot does not refund the RPM token.
        expect(await check()).toEqual({
            allowed: false,
            daily: false,
            retryAfterSeconds: expect.any(Number),
        });
    });

    it("keeps other configured catalog model limits at 60 RPM or higher", () => {
        for (const model of getModels()) {
            const limit = getRegistryModelDefinition(model).perUserRpm;
            if (limit != null && !QUOTA_BOUND_MODELS.has(model)) {
                expect(limit).toBeGreaterThanOrEqual(60);
            }
        }
    });

    const free: ModelDefinition = {
        aliases: [],
        provider: "test",
        publisher: "Test",
        category: "text",
        cost: {},
        priceMultiplier: 1,
        paidOnly: false,
        addedDate: 0,
        title: "Test",
    };

    it("publishes the shared ceiling or a lower publisher limit only for free models", () => {
        expect(modelInfoFromDefinition("test", free).per_user_rpm).toBe(20);
        expect(
            modelInfoFromDefinition("test", { ...free, perUserRpm: 0.5 })
                .per_user_rpm,
        ).toBe(0.5);
        const higher = { ...free, perUserRpm: 30 };
        expect(modelInfoFromDefinition("test", higher).per_user_rpm).toBe(20);
        expect(
            modelInfoFromDefinition("test", higher, { agent: true })
                .per_user_rpm,
        ).toBe(30);
        expect(
            modelInfoFromDefinition("test", { ...higher, paidOnly: true })
                .per_user_rpm,
        ).toBe(20);
        expect(
            modelInfoFromDefinition("test", {
                ...higher,
                cost: { promptTextTokens: 1 },
            }).per_user_rpm,
        ).toBe(30);
    });

    it("shares twenty free requests across models and keys, including paid-only models but excluding priced choices", async () => {
        const user = crypto.randomUUID();
        const models: Record<string, ModelDefinition> = {
            first: { ...free, perUserRpm: 0.5 },
            second: { ...free, perUserRpm: 30 },
            third: free,
            paid: { ...free, cost: { promptTextTokens: 1 } },
            restricted: { ...free, paidOnly: true },
        };
        const app = new Hono<Env>();
        app.get("/:user/:key/:models", async (c) => {
            c.set("auth", {
                requireUser: () => ({ id: c.req.param("user") }),
                apiKey: { id: c.req.param("key") },
            } as never);
            const candidates = c.req
                .param("models")
                .split(",")
                .map((id) => ({ id, definition: models[id] }));
            const { result } = await withModelFallback(
                candidates,
                async ({ id }) => {
                    if (id === "first")
                        throw new Error("Network connection lost.");
                    return id;
                },
                [],
                (candidate) =>
                    enforceModelRateLimit(c, candidate, candidates.length > 1),
            );
            return c.text(result);
        });
        app.onError((error, c) => {
            if (!(error instanceof UpstreamError)) throw error;
            return c.text(error.message, error.status);
        });
        const get = (path: string) => app.request(`/${user}/${path}`, {}, env);

        // A retry uses one free slot. A stricter publisher refusal uses none.
        expect(await (await get("key1/first,second")).text()).toBe("second");
        expect((await get("key2/first")).status).toBe(429);
        expect((await get("key2/restricted")).status).toBe(200);
        for (let i = 2; i < 20; i++)
            expect((await get("key1/second")).status).toBe(200);
        const blocked = await get("key2/third");
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get("Retry-After")).toMatch(/^[1-3]$/);
        const burstMessage = await blocked.text();
        expect(burstMessage).toContain(
            "20 requests per minute across all free models",
        );
        expect(burstMessage).not.toContain("priced model");
        const paid = await get("key2/third,paid");
        expect(await paid.text()).toBe("paid");
        expect(paid.headers.get("Retry-After")).toBeNull();
        expect((await get("key2/restricted")).status).toBe(429);
        expect(
            (await app.request(`/${crypto.randomUUID()}/key3/third`, {}, env))
                .status,
        ).toBe(200);
    });

    it("expires free requests individually after 24 hours, including across eviction", async () => {
        const user = crypto.randomUUID();
        const namespace = env.COMMUNITY_MODEL_RATE_LIMITER;
        const stub = namespace.get(
            namespace.idFromName(`free-models:${user}`),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const now = Date.now();
        const day = 86_400_000;
        // One slot just expired. The next one expires in an hour.
        await runInDurableObject(stub, async (_, state) => {
            await state.storage.put("state", {
                rpm: 20,
                tokens: 20,
                updatedAt: now,
                admissions: [
                    now - day,
                    ...Array.from(
                        { length: 1999 },
                        (_, i) => now - day + 3_600_000 + i * 30_000,
                    ),
                ],
            });
        });
        await evictDurableObject(stub);

        const app = new Hono<Env>();
        app.get("/:key/:model", async (c) => {
            c.set("auth", {
                requireUser: () => ({ id: user }),
                apiKey: { id: c.req.param("key") },
            } as never);
            await enforceModelRateLimit(c, {
                id: c.req.param("model"),
                definition: {
                    ...free,
                    paidOnly: c.req.param("model") === "restricted",
                },
            });
            return c.text("ok");
        });
        app.onError((error, c) => {
            if (!(error instanceof UpstreamError)) throw error;
            return c.text(error.message, error.status);
        });
        expect((await app.request("/key1/first", {}, env)).status).toBe(200);
        await evictDurableObject(stub);
        const denied = await app.request("/key2/restricted", {}, env);
        expect(denied.status).toBe(429);
        const dailyMessage = await denied.text();
        expect(dailyMessage).toContain("2,000 requests in the past 24 hours");
        expect(dailyMessage).toContain("choose a priced model");
        expect(dailyMessage).toContain("https://enter.pollinations.ai/models");
        const delay = Number(denied.headers.get("Retry-After"));
        expect(delay).toBeGreaterThan(3590);
        expect(delay).toBeLessThanOrEqual(3600);
        await runInDurableObject(stub, async (_, state) => {
            const saved = await state.storage.get<{
                admissions: number[];
                tokens: number;
            }>("state");
            expect(saved?.admissions).toHaveLength(2000);
            expect(saved?.tokens).toBe(19);
            expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(
                now + day,
            );
        });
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
                definition: { ...free, perUserRpm: 1 },
            },
            open: { id: "open", definition: free },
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
