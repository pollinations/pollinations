import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, expect } from "vitest";
import worker from "../../src/index.ts";
import { syncModel3dEnvironment } from "../../src/model3d/env.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

type ProviderBody = Record<string, unknown>;
let reportedFalUnits: number | undefined;
let reportedInferenceportCost: number | undefined;
let meshDownload: (() => Response) | undefined;

function create3dMocks() {
    const inferenceportBodies: ProviderBody[] = [];
    const falBodies: ProviderBody[] = [];
    const tinybird = createMockTinybird();
    const tinybirdHandler =
        tinybird.handlerMap["api.europe-west2.gcp.tinybird.co"];
    tinybird.handlerMap["api.europe-west2.gcp.tinybird.co"] = async (
        request: Request,
    ) => {
        if (request.url.includes("public_model_stats.json")) {
            return Response.json({ data: [] });
        }
        return tinybirdHandler(request);
    };

    return createFetchMock({
        tinybird,
        inferenceport: {
            state: { bodies: inferenceportBodies },
            handlerMap: {
                "api.inferenceport.ai": async (request: Request) => {
                    if (request.method === "POST") {
                        inferenceportBodies.push(await request.json());
                        return Response.json({ job_id: "job-1" });
                    }
                    const ip3d = String(
                        inferenceportBodies.at(-1)?.model,
                    ).startsWith("ip3d-");
                    const glb = Buffer.alloc(24);
                    glb.write("glTF");
                    glb.writeUInt32LE(2, 4);
                    glb.writeUInt32LE(24, 8);
                    glb.writeUInt32LE(4, 12);
                    glb.write("JSON{}  ", 16);
                    return Response.json({
                        status: "completed",
                        data: [
                            {
                                model_glb_b64_bytes: ip3d
                                    ? glb.toString("base64")
                                    : btoa("glTF"),
                            },
                        ],
                        ...(reportedInferenceportCost === undefined
                            ? {}
                            : {
                                  usage: {
                                      payg_credits_charged:
                                          reportedInferenceportCost,
                                  },
                              }),
                    });
                },
            },
            reset: () => {
                inferenceportBodies.length = 0;
            },
        },
        fal: {
            state: { bodies: falBodies },
            handlerMap: {
                "queue.fal.run": async (request: Request) => {
                    const pathname = new URL(request.url).pathname;
                    if (request.method === "POST") {
                        falBodies.push(await request.json());
                        return Response.json(
                            {
                                request_id: "request-1",
                                status_url:
                                    "https://queue.fal.run/requests/request-1/status",
                                response_url:
                                    "https://queue.fal.run/requests/request-1/result",
                            },
                            { status: 202 },
                        );
                    }
                    if (pathname.endsWith("/status")) {
                        return Response.json({ status: "COMPLETED" });
                    }
                    return Response.json(
                        {
                            model_mesh: {
                                url: "https://models.example.test/model.glb",
                            },
                        },
                        {
                            headers:
                                reportedFalUnits === undefined
                                    ? {}
                                    : {
                                          "x-fal-billable-units":
                                              String(reportedFalUnits),
                                      },
                        },
                    );
                },
                "models.example.test": async () => {
                    if (meshDownload) return meshDownload();
                    if (reportedFalUnits === undefined)
                        return new Response(new TextEncoder().encode("glTF"));
                    const glb = Buffer.alloc(24);
                    glb.write("glTF");
                    glb.writeUInt32LE(2, 4);
                    glb.writeUInt32LE(24, 8);
                    glb.writeUInt32LE(4, 12);
                    glb.write("JSON", 16);
                    glb.write("{}  ", 20);
                    return new Response(glb);
                },
            },
            reset: () => {
                falBodies.length = 0;
            },
        },
    });
}

let mocks: ReturnType<typeof create3dMocks>;

beforeEach(() => {
    reportedFalUnits = undefined;
    reportedInferenceportCost = undefined;
    meshDownload = undefined;
    mocks = create3dMocks();
});

afterEach(async () => {
    await teardownFetchMock();
    mocks.tinybird.reset();
    mocks.inferenceport.reset();
    mocks.fal.reset();
});

async function fetch3d(
    path: string,
    init: RequestInit = {},
    bindings = withInlineGenerationCoordinator(env),
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        bindings,
        ctx,
    );
    await response.clone().arrayBuffer();
    await waitOnExecutionContext(ctx);
    return response;
}

test("IP3D v1.0 quotes reference costs and settles the actual provider receipt once", async () => {
    await mocks.enable("tinybird", "inferenceport");
    const model = "inferenceport-ai/ip3d-v1.0";
    const image = [
        "https://example.com/ref1.png",
        "https://example.com/ref2.jpg",
    ];
    const prompt = `chair-${crypto.randomUUID()}`;
    const path = `/3d/${prompt}`;
    const body = JSON.stringify({ model, image });
    const request = (key: string) => ({
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body,
    });
    const tooLow = await createTestApiKey({
        user: { tierBalance: 10, packBalance: 0.49 },
    });
    expect((await fetch3d(path, request(tooLow.key))).status).toBe(402);
    const questOnly = await createTestApiKey({
        user: { tierBalance: 10, packBalance: 0 },
    });
    expect((await fetch3d(path, request(questOnly.key))).status).toBe(402);
    expect(mocks.inferenceport.state.bodies).toHaveLength(0);

    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 10, packBalance: 5 },
    });
    reportedInferenceportCost = 0.49 + 0.06;
    const bindings = withInlineGenerationCoordinator({
        ...env,
        INFERENCEPORT_API_KEY: "test-only",
    });
    const response = await fetch3d(path, request(key), bindings);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("content-type")).toContain("model/gltf-binary");
    const first = await response.arrayBuffer();
    const cache = await fetch3d(path, request(key), bindings);
    expect(cache.headers.get("x-cache")).toBe("HIT");
    expect(await cache.arrayBuffer()).toEqual(first);
    expect(mocks.inferenceport.state.bodies).toEqual([
        { model: "ip3d-v1.0", prompt, image_urls: image, resolution: "medium" },
    ]);
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: model,
        modelProviderUsed: "inferenceport",
        tokenCountPromptImage: 2,
        tokenCountCompletionImage: 1,
    });
    expect(billed[0].totalPrice).toBeCloseTo(0.49 + 0.06, 10);
    expect(billed[0].totalCost).toBeCloseTo(0.49 + 0.06, 10);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.tierBalance).toBe(10);
    expect(balance.packBalance).toBeCloseTo(5 - 0.49 - 0.06, 10);
}, 15000);

test("POST /3d caches distinct JSON Trellis parameter sets", async () => {
    syncModel3dEnvironment({
        ...env,
        INFERENCEPORT_API_KEY: "ip_test_token",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "inferenceport");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 2, packBalance: 2 },
    });
    const prompt = crypto.randomUUID();

    for (const [resolution, seed] of [
        ["low", 101],
        ["high", 202],
    ] as const) {
        const response = await fetch3d(`/3d/${prompt}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: "trellis-2",
                image: ["https://example.com/reference.jpg"],
                resolution,
                seed,
            }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("X-Cache")).toBe("MISS");
        expect(await response.text()).toBe("glTF");
    }

    expect(mocks.inferenceport.state.bodies).toEqual([
        {
            model: "trellis2",
            image_urls: ["https://example.com/reference.jpg"],
            resolution: "low",
        },
        {
            model: "trellis2",
            image_urls: ["https://example.com/reference.jpg"],
            resolution: "high",
        },
    ]);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    expect(mocks.tinybird.state.events).toEqual([
        expect.objectContaining({
            modelRequested: "trellis-2",
            modelUsed: "microsoft/trellis-2",
            tokenPriceCompletionImage: 0.24,
            totalPrice: 0.24,
        }),
        expect.objectContaining({
            modelRequested: "trellis-2",
            modelUsed: "microsoft/trellis-2",
            costVariant: "high",
            tokenPriceCompletionImage: 0.35,
            totalPrice: 0.35,
        }),
    ]);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.tierBalance).toBe(2);
    expect(balance.packBalance).toBeCloseTo(1.41, 10);
});

test("POST /3d sends JSON image and seed to the existing Rodin provider path", async () => {
    syncModel3dEnvironment({
        ...env,
        FAL_KEY: "fal_test_key",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "fal");
    const { key } = await createTestApiKey({
        user: { packBalance: 1 },
    });

    const response = await fetch3d(`/3d/${crypto.randomUUID()}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: "hyper3d-rodin",
            image: "https://example.com/reference.jpg?crop=1,2",
            seed: 42,
        }),
    });

    expect(response.status).toBe(200);
    expect(mocks.fal.state.bodies).toEqual([
        {
            image_urls: ["https://example.com/reference.jpg?crop=1,2"],
            prompt: expect.any(String),
            seed: 42,
        },
    ]);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "hyper3d-rodin",
        modelUsed: "hyper3d/rodin-2.5",
        tokenPriceCompletionImage: 0.1,
        totalPrice: 0.1,
    });
}, 10_000);

test("concurrent identical POST /3d requests share one generation", async () => {
    syncModel3dEnvironment({
        ...env,
        FAL_KEY: "fal_test_key",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "fal");
    const { key } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const bindings = withInlineGenerationCoordinator(env);
    const path = `/3d/${crypto.randomUUID()}`;
    const init = () => ({
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "hyper3d-rodin", seed: 42 }),
    });

    const [first, joined] = await Promise.all([
        fetch3d(path, init(), bindings),
        fetch3d(path, init(), bindings),
    ]);

    expect(first.status).toBe(200);
    expect(joined.status).toBe(200);
    expect(mocks.fal.state.bodies).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
}, 10_000);

test("media Responses and Chat reuse native text-to-3D generation", async () => {
    const bindings = withInlineGenerationCoordinator({
        ...env,
        FAL_KEY: "fal_test_key",
    });
    await mocks.enable("tinybird", "fal");
    const { key } = await createTestApiKey({ user: { packBalance: 1 } });
    const prompt = `a model with literal %2F ${crypto.randomUUID()}`;
    let link: string | null = null;
    for (const protocol of ["responses", "chat/completions"]) {
        const response = await fetch3d(
            `/v1/${protocol}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "hyper3d/rodin-2.5",
                    ...(protocol === "responses"
                        ? { input: prompt }
                        : { messages: [{ role: "user", content: prompt }] }),
                }),
            },
            bindings,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.text()).toContain("[3D model](https://media.");
        if (link) expect(response.headers.get("Link")).toBe(link);
        link = response.headers.get("Link");
    }
    expect(mocks.fal.state.bodies).toEqual([{ prompt }]);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
}, 10_000);

test("POST /3d preserves authentication and rejects ignored parameters", async ({
    paidApiKey,
}) => {
    syncModel3dEnvironment({
        ...env,
        INFERENCEPORT_API_KEY: "ip_test_token",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "inferenceport");
    const body = {
        model: "trellis-2",
        image: "https://example.com/reference.jpg",
        resolution: "low",
    };

    const unauthenticated = await fetch3d("/3d/auth-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    expect(unauthenticated.status).toBe(401);

    const queryAuthenticated = await fetch3d(
        `/3d/query-auth?key=${paidApiKey}&safe=false`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        },
    );
    expect(queryAuthenticated.status).toBe(200);
    await queryAuthenticated.arrayBuffer();

    for (const invalidBody of [
        { ...body, safe: true },
        { ...body, format: "glb" },
        { ...body, resolution: "ultra" },
        { ...body, image: "ftp://example.com/reference.jpg" },
        { ...body, seed: "42" },
    ]) {
        const response = await fetch3d("/3d/validation-check", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(invalidBody),
        });
        expect(response.status).toBe(400);
    }

    for (const query of [
        "model=hyper3d-rodin",
        `image=${encodeURIComponent("https://example.com/other.jpg")}`,
        "resolution=high",
        "seed=42",
    ]) {
        const response = await fetch3d(`/3d/query-validation?${query}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
    }

    expect(mocks.inferenceport.state.bodies).toHaveLength(1);
});

test("GET /3d keeps query behavior and Trellis resolution", async ({
    paidApiKey,
}) => {
    syncModel3dEnvironment({
        ...env,
        INFERENCEPORT_API_KEY: "ip_test_token",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "inferenceport");

    const response = await fetch3d(
        `/3d/${crypto.randomUUID()}?model=trellis-2&image=${encodeURIComponent("https://example.com/reference.jpg")}&resolution=medium`,
        { headers: { Authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cache")).toBe("MISS");
    expect(mocks.inferenceport.state.bodies[0]).toMatchObject({
        resolution: "medium",
    });
});

// Use an atypical provider quantity to prove billing is not hardcoded to one request.
test("Tripo P2 bills provider usage once across joined requests and cached retrieval", async () => {
    reportedFalUnits = 220;
    const bindings = withInlineGenerationCoordinator({
        ...env,
        FAL_KEY: "fal_test_key",
    });
    await mocks.enable("tinybird", "fal");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 5 },
        allowedModels: ["tripo3d/p2"],
    });
    const path = `/3d/${crypto.randomUUID()}`;
    const init = {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "tripo3d/p2", seed: 42 }),
    };
    const [first, joined] = await Promise.all([
        fetch3d(path, init, bindings),
        fetch3d(path, init, bindings),
    ]);
    expect(first.status).toBe(200);
    expect(joined.status).toBe(200);
    expect(await first.arrayBuffer()).toEqual(await joined.arrayBuffer());
    const cached = await fetch3d(path, init, bindings);
    expect(cached.status).toBe(200);
    expect(cached.headers.get("x-cache")).toBe("HIT");
    expect(mocks.fal.state.bodies).toHaveLength(1);
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: "tripo3d/p2",
        modelProviderUsed: "fal",
        totalPrice: 2.2,
        totalCost: 2.2,
    });
    expect(
        (await getUserBalance(drizzle(env.DB), userId)).packBalance,
    ).toBeCloseTo(2.8, 10);
    const { key: questKey } = await createTestApiKey({
        user: { tierBalance: 5, packBalance: 0 },
    });
    const rejected = await fetch3d(
        `/3d/${crypto.randomUUID()}?model=tripo3d%2Fp2`,
        { headers: { Authorization: `Bearer ${questKey}` } },
        bindings,
    );
    expect(rejected.status).toBe(402);
    expect(mocks.fal.state.bodies).toHaveLength(1);
}, 15000);

test("refuses 3D generation before upstream when paid balance cannot cover the option price", async () => {
    syncModel3dEnvironment({
        ...env,
        INFERENCEPORT_API_KEY: "ip_test_token",
        FAL_KEY: "fal_test_token",
    } as CloudflareBindings);
    await mocks.enable("tinybird", "inferenceport", "fal");

    const belowTripo = await createTestApiKey({
        user: { packBalance: 1.09999999 },
        allowedModels: ["tripo3d/p2"],
    });
    const tripoPost = await fetch3d(`/3d/${crypto.randomUUID()}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${belowTripo.key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "tripo3d/p2", seed: 1 }),
    });
    expect(tripoPost.status).toBe(402);
    const tripoGet = await fetch3d(
        `/3d/${crypto.randomUUID()}?model=tripo3d%2Fp2`,
        { headers: { Authorization: `Bearer ${belowTripo.key}` } },
    );
    expect(tripoGet.status).toBe(402);
    expect(mocks.fal.state.bodies).toHaveLength(0);

    const exactTripo = await createTestApiKey({
        user: { packBalance: 1.1 },
        allowedModels: ["tripo3d/p2"],
    });
    reportedFalUnits = 110;
    const funded = await fetch3d(
        `/3d/${crypto.randomUUID()}?model=tripo3d%2Fp2`,
        { headers: { Authorization: `Bearer ${exactTripo.key}` } },
        withInlineGenerationCoordinator({ ...env, FAL_KEY: "fal_test_token" }),
    );
    expect(funded.status).toBe(200);
    expect(mocks.fal.state.bodies).toHaveLength(1);
    expect(
        (await getUserBalance(drizzle(env.DB), exactTripo.userId)).packBalance,
    ).toBe(0);

    const quarterBalance = await createTestApiKey({
        user: { packBalance: 0.25 },
        allowedModels: ["microsoft/trellis-2"],
    });
    const highTrellis = await fetch3d(`/3d/${crypto.randomUUID()}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${quarterBalance.key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: "trellis-2",
            resolution: "high",
            image: ["https://example.com/ref.jpg"],
        }),
    });
    expect(highTrellis.status).toBe(402);
    expect(mocks.inferenceport.state.bodies).toHaveLength(0);

    const lowTrellis = await fetch3d(
        `/3d/${crypto.randomUUID()}?model=trellis-2&resolution=low&image=${encodeURIComponent("https://example.com/ref.jpg")}`,
        { headers: { Authorization: `Bearer ${quarterBalance.key}` } },
    );
    expect(lowTrellis.status).toBe(200);
    expect(mocks.inferenceport.state.bodies).toHaveLength(1);
    expect(
        (await getUserBalance(drizzle(env.DB), quarterBalance.userId))
            .packBalance,
    ).toBeCloseTo(0.01, 10);
}, 15000);

test("Meshy requests an untextured GLB and bills fal's reported units", async () => {
    reportedFalUnits = 1.25;
    await mocks.enable("tinybird", "fal");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 2, packBalance: 2 },
    });
    const prompt = "A ceramic cup";
    const response = await fetch3d(
        `/3d/${encodeURIComponent(prompt)}`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            // Meshy has no seed; it only keys the cache, as on other models.
            body: JSON.stringify({ model: "meshy/meshy-7.5", seed: 42 }),
        },
        withInlineGenerationCoordinator({ ...env, FAL_KEY: "fal_test_key" }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("model/gltf-binary");
    expect(mocks.fal.state.bodies).toEqual([
        { prompt, mode: "preview", target_formats: ["glb"] },
    ]);
    const billed = mocks.tinybird.state.events.filter(
        (row) => row.isBilledUsage,
    );
    expect(billed).toEqual([
        expect.objectContaining({
            modelUsed: "meshy/meshy-7.5",
            modelProviderUsed: "fal",
            totalCost: 1,
            totalPrice: 1,
        }),
    ]);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 2,
        packBalance: 1,
    });
}, 15000);

const CHUNK_BYTES = 256 * 1024;
// The DOM lib's Crypto type hides Workers' DigestStream.
const { DigestStream: Digest } = crypto as unknown as {
    DigestStream: typeof DigestStream;
};

/** A GLB declaring `size` bytes, sent in chunks until `sent` bytes left. */
function meshStream(
    size: number,
    { sent = size, broken = false, onChunk = (_: Uint8Array) => {} } = {},
) {
    let offset = 0;
    return new ReadableStream<Uint8Array>(
        {
            pull(controller) {
                if (offset >= sent) {
                    if (broken) controller.error(new Error("Connection lost"));
                    else controller.close();
                    return;
                }
                const chunk = Buffer.alloc(
                    Math.min(CHUNK_BYTES, sent - offset),
                    offset / CHUNK_BYTES,
                );
                if (!offset) {
                    chunk.write("glTF");
                    chunk.writeUInt32LE(2, 4);
                    chunk.writeUInt32LE(size, 8);
                }
                offset += chunk.length;
                onChunk(chunk);
                controller.enqueue(chunk);
            },
        },
        { highWaterMark: 0 },
    );
}

test("an 80 MB fal mesh streams into storage, bills once and replays from cache", async () => {
    const size = 80 * 1024 * 1024;
    reportedFalUnits = 110;
    let pulled = 0;
    const source = new Digest("SHA-256");
    const sourceWriter = source.getWriter();
    meshDownload = () =>
        new Response(
            meshStream(size, {
                onChunk(chunk) {
                    pulled += chunk.length;
                    void sourceWriter.write(chunk.slice());
                },
            }),
            { headers: { "content-length": String(size) } },
        );
    await mocks.enable("tinybird", "fal");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 5 },
    });
    let pulledBeforeStorage: number | undefined;
    const bindings = withInlineGenerationCoordinator({
        ...env,
        FAL_KEY: "fal_test_key",
        MEDIA: {
            get: (...args: Parameters<typeof env.MEDIA.get>) =>
                env.MEDIA.get(...args),
            async putStream(...args: Parameters<typeof env.MEDIA.putStream>) {
                // Storage is not reading yet, so neither may the download.
                await new Promise((resolve) => setTimeout(resolve, 100));
                pulledBeforeStorage = pulled;
                await env.MEDIA.putStream(...args);
            },
        } as unknown as typeof env.MEDIA,
    });
    const path = `/3d/${crypto.randomUUID()}?model=tripo3d%2Fp2`;
    const digests: ArrayBuffer[] = [];
    for (const cache of ["MISS", "HIT"]) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                headers: { Authorization: `Bearer ${key}` },
            }),
            bindings,
            ctx,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("x-cache")).toBe(cache);
        expect(response.headers.get("content-type")).toBe("model/gltf-binary");
        const stored = new Digest("SHA-256");
        await response.body?.pipeTo(stored);
        digests.push(await stored.digest);
        await waitOnExecutionContext(ctx);
    }
    await sourceWriter.close();
    const expected = await source.digest;
    expect(digests).toEqual([expected, expected]);
    expect(pulled).toBe(size);
    expect(pulledBeforeStorage).toBeLessThanOrEqual(4 * CHUNK_BYTES);
    expect(mocks.fal.state.bodies).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
    expect(
        (await getUserBalance(drizzle(env.DB), userId)).packBalance,
    ).toBeCloseTo(3.9, 10);
}, 60_000);

test.for([
    [
        "breaks off",
        "tripo3d/p2",
        () => meshStream(1e6, { sent: 5e5, broken: true }),
    ],
    ["ends early", "tripo3d/p2", () => meshStream(1e6, { sent: 5e5 })],
    [
        "runs past its declared size",
        "tripo3d/p2",
        () => meshStream(5e5, { sent: 1e6 }),
    ],
    ["is empty", "tripo3d/p2", () => meshStream(0)],
    [
        "is not a GLB",
        "tripo3d/p2",
        () => new Response("<html>an error page</html>").body,
    ],
    ["is empty", "hyper3d/rodin-2.5", () => meshStream(0)],
    [
        "breaks off",
        "hyper3d/rodin-2.5",
        () => meshStream(1e6, { sent: 5e5, broken: true }),
    ],
] as const)(
    "a fal mesh that %s (%s) is neither billed nor cached",
    { timeout: 15_000 },
    async ([, model, body]) => {
        reportedFalUnits = 110;
        meshDownload = () => new Response(body());
        await mocks.enable("tinybird", "fal");
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 5 },
        });
        const bindings = withInlineGenerationCoordinator({
            ...env,
            FAL_KEY: "fal_test_key",
        });
        const path = `/3d/${crypto.randomUUID()}?model=${encodeURIComponent(model)}`;
        const init = { headers: { Authorization: `Bearer ${key}` } };
        const billed = () =>
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage);

        const failed = await fetch3d(path, init, bindings);
        expect(failed.status).toBeGreaterThanOrEqual(500);
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(billed()).toHaveLength(0);
        expect(
            (await getUserBalance(drizzle(env.DB), userId)).packBalance,
        ).toBe(5);

        meshDownload = undefined;
        const retried = await fetch3d(path, init, bindings);
        expect(retried.status).toBe(200);
        expect(retried.headers.get("x-cache")).toBe("MISS");
        expect(billed()).toHaveLength(1);
    },
);
