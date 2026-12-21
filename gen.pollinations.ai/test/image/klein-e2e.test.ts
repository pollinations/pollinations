import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, test, vi } from "vitest";
import worker from "../../src/index.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const model = "black-forest-labs/flux.2-klein-4b";
const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const invalidReference =
    "Invalid reference image: Image too small: 63×52. Both dimensions must be at least 64px";

afterEach(teardownFetchMock);

// fal is the fallback for a Klein 5xx; here it fails too, so nothing is charged.
const falDown = {
    state: null,
    handlerMap: {
        "queue.fal.run": async () =>
            Response.json({ detail: "fal unavailable" }, { status: 503 }),
    },
    reset: () => {},
};

test.for([
    [400, 400, invalidReference],
    [500, 502, "fal unavailable"],
    [503, 502, "fal unavailable"],
] as const)(
    "Klein backend status %s returns %s without charging",
    async ([backendStatus, status, detail]) => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const mocks = createFetchMock({
            tinybird: createMockTinybird(),
            fal: falDown,
        });
        await mocks.enable("tinybird", "fal");
        const backend = vi.fn(async () =>
            Response.json(
                {
                    detail:
                        backendStatus === 400
                            ? invalidReference
                            : "Internal Server Error",
                },
                { status: backendStatus },
            ),
        );
        const bindings = withInlineGenerationCoordinator({
            ...env,
            FAL_KEY: "test-fal-key",
            KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
        });
        const before = await getUserBalance(drizzle(env.DB), userId);
        for (const surface of ["native", "openai"]) {
            const ctx = createExecutionContext();
            const request =
                surface === "native"
                    ? new Request(
                          `https://gen.pollinations.ai/image/klein-${crypto.randomUUID()}?model=${model}`,
                          { headers: { authorization: `Bearer ${key}` } },
                      )
                    : new Request(
                          "https://gen.pollinations.ai/v1/images/edits",
                          {
                              method: "POST",
                              headers: {
                                  authorization: `Bearer ${key}`,
                                  "content-type": "application/json",
                              },
                              body: JSON.stringify({
                                  model,
                                  prompt: `Klein ${crypto.randomUUID()}`,
                                  size: "1024x1024",
                                  image: [
                                      {
                                          image_url: `data:image/png;base64,${png}`,
                                      },
                                  ],
                              }),
                          },
                      );
            const response = await worker.fetch(request, bindings, ctx);
            const body = await response.text();
            expect(response.status, `${surface}: ${body}`).toBe(status);
            expect(body).toContain(detail);
            await waitOnExecutionContext(ctx);
        }
        expect(backend).toHaveBeenCalledTimes(2);
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
    },
);

const reference =
    "https://res.cloudinary.com/demo/image/upload/w_512,h_512/sample.jpg";
test.each([
    { image: undefined, outage: false },
    { image: reference, outage: false },
    { image: undefined, outage: "502" },
    { image: reference, outage: "ProxyError: destination_unavailable" },
    { image: reference, outage: "ProxyError: destination_not_found" },
    { image: undefined, outage: "HandshakeTimeoutError: handshake timeout" },
])(
    "Klein output with reference $image and VPC outage $outage is charged once and cached",
    async ({ image, outage }) => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const downloads: string[] = [];
        const backup = vi.fn(async (request: Request) => {
            expect(request.url).toBe("https://klein-backup.test/generate");
            expect(request.headers.get("x-backend-token")).toBe(
                "gpu-test-token",
            );
            expect(await request.text()).toBe(originalBody);
            return Response.json([{ image: png }]);
        });
        let originalBody: string | undefined;
        const mocks = createFetchMock({
            tinybird: createMockTinybird(),
            reference: {
                state: downloads,
                handlerMap: {
                    "klein-backup.test": backup,
                    "res.cloudinary.com": async (request: Request) => {
                        downloads.push(request.url);
                        return new Response(Buffer.from(png, "base64"), {
                            headers: { "content-type": "image/png" },
                        });
                    },
                },
                reset: () => {
                    downloads.length = 0;
                },
            },
        });
        await mocks.enable("tinybird", "reference");
        const backend = vi.fn(async (_url: string, init: RequestInit) => {
            const body = JSON.parse(init.body as string);
            expect(body.images).toEqual(image ? [png] : undefined);
            originalBody = init.body as string;
            if (outage === "502")
                return new Response("ProxyError: destination_unavailable", {
                    status: 502,
                });
            if (typeof outage === "string") throw new Error(outage);
            return Response.json([{ image: png }]);
        });
        const bindings = withInlineGenerationCoordinator({
            ...env,
            PLN_GPU_TOKEN: "gpu-test-token",
            GPU_BACKUP_ROUTES: { klein: "https://klein-backup.test" },
            KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
        });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const query = new URLSearchParams({ model, seed: "42" });
        if (image) query.set("image", image);
        const url = `https://gen.pollinations.ai/image/klein-${crypto.randomUUID()}?${query}`;
        for (const cache of ["MISS", "HIT"]) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(url, {
                    headers: { authorization: `Bearer ${key}` },
                }),
                bindings,
                ctx,
            );
            expect(response.status).toBe(200);
            expect(response.headers.get("x-cache")).toBe(cache);
            expect(Buffer.from(await response.arrayBuffer())).toEqual(
                Buffer.from(png, "base64"),
            );
            await waitOnExecutionContext(ctx);
        }
        expect(backend).toHaveBeenCalledTimes(1);
        expect(backup).toHaveBeenCalledTimes(outage ? 1 : 0);
        expect([...new Set(downloads)]).toEqual(image ? [image] : []);
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            modelProviderUsed: "vast",
            totalCost: 0.005,
            totalPrice: 0.005,
        });
        const after = await getUserBalance(drizzle(env.DB), userId);
        expect(before.packBalance - after.packBalance).toBeCloseTo(0.005, 8);
    },
);

test.for([
    ["a truncated PNG", Buffer.from(png, "base64").subarray(0, -12)],
    // JPEG frame and end markers without the FF D8 FF signature.
    [
        "bytes with no image signature",
        Buffer.from("0000ffc000070800010001ffd9", "hex"),
    ],
] as const)(
    "Klein rejects %s without charging or caching it",
    async ([, image]) => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const mocks = createFetchMock({ tinybird: createMockTinybird() });
        await mocks.enable("tinybird");
        const backend = vi.fn(async () =>
            Response.json([{ image: image.toString("base64") }]),
        );
        const bindings = withInlineGenerationCoordinator({
            ...env,
            KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
        });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const url = `https://gen.pollinations.ai/image/klein-${crypto.randomUUID()}?model=${model}&seed=42`;
        for (const _ of [1, 2]) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(url, {
                    headers: { authorization: `Bearer ${key}` },
                }),
                bindings,
                ctx,
            );
            expect(response.status).toBe(502);
            await waitOnExecutionContext(ctx);
        }
        // The failure is not cached, so the second request reaches the backend.
        expect(backend).toHaveBeenCalledTimes(2);
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
    },
);

test("Klein is served by fal and charged once when the Vast tunnel is down", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const falRequests: string[] = [];
    const mocks = createFetchMock({
        tinybird: createMockTinybird(),
        fal: {
            state: falRequests,
            handlerMap: {
                "queue.fal.run": async (request: Request) => {
                    falRequests.push(request.url);
                    if (request.method === "POST") {
                        return Response.json({
                            request_id: "klein",
                            status_url:
                                "https://queue.fal.run/requests/klein/status",
                            response_url:
                                "https://queue.fal.run/requests/klein",
                        });
                    }
                    return request.url.endsWith("/status")
                        ? Response.json({ status: "COMPLETED" })
                        : Response.json({
                              images: [{ url: "https://fal.media/klein.png" }],
                              has_nsfw_concepts: [false],
                          });
                },
                "fal.media": async () =>
                    new Response(Buffer.from(png, "base64"), {
                        headers: { "content-type": "image/png" },
                    }),
            },
            reset: () => {
                falRequests.length = 0;
            },
        },
    });
    await mocks.enable("tinybird", "fal");
    const backend = vi.fn(
        async () =>
            new Response("ProxyError: destination_unavailable", {
                status: 502,
            }),
    );
    const bindings = withInlineGenerationCoordinator({
        ...env,
        FAL_KEY: "test-fal-key",
        KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
    });
    const before = await getUserBalance(drizzle(env.DB), userId);
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(
            `https://gen.pollinations.ai/image/klein-${crypto.randomUUID()}?model=${model}`,
            { headers: { authorization: `Bearer ${key}` } },
        ),
        bindings,
        ctx,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(falRequests[0]).toBe("https://queue.fal.run/fal-ai/flux-2/klein/4b");
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelProviderUsed: "fal",
        totalPrice: 0.005,
    });
    const after = await getUserBalance(drizzle(env.DB), userId);
    expect(before.packBalance - after.packBalance).toBeCloseTo(0.005, 8);
}, 20_000);

test("Klein skips the fal fallback when the request exceeds its reference cap", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const falRequests: unknown[] = [];
    const reference =
        "https://res.cloudinary.com/demo/image/upload/w_512,h_512/sample.jpg";
    const mocks = createFetchMock({
        tinybird: createMockTinybird(),
        reference: {
            state: null,
            handlerMap: {
                "res.cloudinary.com": async () =>
                    new Response(Buffer.from(png, "base64"), {
                        headers: { "content-type": "image/png" },
                    }),
            },
            reset: () => {},
        },
        fal: {
            state: falRequests,
            handlerMap: {
                "queue.fal.run": async (request: Request) => {
                    if (request.method === "POST") {
                        falRequests.push(await request.clone().json());
                        return Response.json({
                            request_id: "klein",
                            status_url:
                                "https://queue.fal.run/requests/klein/status",
                            response_url:
                                "https://queue.fal.run/requests/klein",
                        });
                    }
                    return request.url.endsWith("/status")
                        ? Response.json({ status: "COMPLETED" })
                        : Response.json({
                              images: [{ url: "https://fal.media/klein.png" }],
                              has_nsfw_concepts: [false],
                          });
                },
                "fal.media": async () =>
                    new Response(Buffer.from(png, "base64"), {
                        headers: { "content-type": "image/png" },
                    }),
            },
            reset: () => {
                falRequests.length = 0;
            },
        },
    });
    await mocks.enable("tinybird", "reference", "fal");
    const backend = vi.fn(
        async () =>
            new Response("ProxyError: destination_unavailable", {
                status: 502,
            }),
    );
    const bindings = withInlineGenerationCoordinator({
        ...env,
        FAL_KEY: "test-fal-key",
        KLEIN_VPC: { fetch: backend } as unknown as Fetcher,
    });
    const before = await getUserBalance(drizzle(env.DB), userId);
    const query = new URLSearchParams({
        model,
        image: Array(5).fill(reference).join("|"),
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(
            `https://gen.pollinations.ai/image/klein-${crypto.randomUUID()}?${query}`,
            { headers: { authorization: `Bearer ${key}` } },
        ),
        bindings,
        ctx,
    );
    const body = await response.text();
    await waitOnExecutionContext(ctx);
    // The primary accepts up to ten references and failed with 502; the fal
    // route caps references at four, so it must be skipped instead of being
    // called with five and answering with a misleading provider 400.
    expect(response.status, body).toBe(502);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(falRequests).toEqual([]);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
}, 20_000);
