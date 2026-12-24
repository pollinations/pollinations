import {
    createExecutionContext,
    createMessageBatch,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getUserBalance } from "@shared/billing/balance.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index.ts";

afterEach(() => vi.restoreAllMocks());

const OUTPUT = Uint8Array.from(
    atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lPFCAAAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
);

function mockReplicate(
    hold: boolean,
    tinybird: ReturnType<typeof createMockTinybird>,
    video?: () => Response,
) {
    let executions = 0;
    let releaseGeneration: () => void = () => {};
    const inFlight = hold
        ? new Promise<void>((resolve) => {
              releaseGeneration = resolve;
          })
        : Promise.resolve();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(
            input instanceof Request ? input.url : String(input),
        );
        if (url.host === "api.replicate.com") {
            executions++;
            await inFlight;
            return Response.json(
                {
                    id: "wave5-stream-test",
                    status: "succeeded",
                    output: video
                        ? "https://replicate.delivery/wan.mp4"
                        : ["https://replicate.delivery/wave5.png"],
                },
                { status: 201 },
            );
        }
        if (url.host === "replicate.delivery") {
            if (video) return video();
            return new Response(OUTPUT, {
                headers: { "content-type": "image/png" },
            });
        }
        if (url.pathname === "/v0/pipes/public_model_stats.json") {
            return Response.json({ data: [] });
        }
        const handler = tinybird.handlerMap[url.host];
        if (handler) return handler(new Request(input, init));
        throw new Error(
            `Unexpected outbound request: ${url.host}${url.pathname}`,
        );
    });
    return {
        get executions() {
            return executions;
        },
        release: releaseGeneration,
        async drain() {
            // Let detached settlement (DO alarms, waitUntil billing) finish so
            // no storage is touched after the test ends.
            await vi.waitFor(() => {
                expect(
                    tinybird.state.events.some((event) => event.isBilledUsage),
                ).toBe(true);
            });
        },
    };
}

it.each([false, true])(
    "settles a lengthless video only after storage (interrupted=%s)",
    async (interrupted) => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        env.REPLICATE_API_TOKEN = "workers-test-only";
        const tinybird = createMockTinybird();
        const billed = () =>
            tinybird.state.events.filter((event) => event.isBilledUsage);
        const gate = Promise.withResolvers<void>();
        let downloading = false;
        const provider = mockReplicate(
            false,
            tinybird,
            () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(Uint8Array.of(1, 2));
                        },
                        async pull(controller) {
                            downloading = true;
                            await gate.promise;
                            if (interrupted)
                                return controller.error(
                                    new Error("Video download interrupted"),
                                );
                            controller.enqueue(Uint8Array.of(3, 4));
                            controller.close();
                        },
                    }),
                    { headers: { "content-type": "video/mp4" } },
                ),
        );
        const url = `https://gen.pollinations.ai/image/${crypto.randomUUID()}?model=alibaba/wan-2.7&duration=5&seed=1`;
        const request = () =>
            new Request(url, { headers: { authorization: `Bearer ${key}` } });
        const balance = async () =>
            (await getUserBalance(drizzle(env.DB), userId)).packBalance;
        const before = await balance();
        const ctx = createExecutionContext();
        const pending = worker.fetch(request(), env, ctx);
        try {
            await vi.waitFor(() => expect(downloading).toBe(true), {
                timeout: 5000,
            });
            expect(billed()).toHaveLength(0);
        } finally {
            gate.resolve();
        }
        const response = await pending;
        await waitOnExecutionContext(ctx);
        if (interrupted) {
            expect(response.status).toBeGreaterThanOrEqual(500);
            await response.body?.cancel();
            // Settlement is detached: wait for its event before checking it.
            await vi.waitFor(() =>
                expect(tinybird.state.events.length).toBeGreaterThan(0),
            );
            expect(billed()).toHaveLength(0);
            expect(await balance()).toBe(before);
        } else {
            expect(response.status).toBe(200);
            expect(await response.bytes()).toEqual(Uint8Array.of(1, 2, 3, 4));
            const replayCtx = createExecutionContext();
            const replay = await worker.fetch(request(), env, replayCtx);
            expect(replay.headers.get("X-Cache")).toBe("HIT");
            expect(await replay.bytes()).toEqual(Uint8Array.of(1, 2, 3, 4));
            await waitOnExecutionContext(replayCtx);
            await provider.drain();
            expect(billed()).toHaveLength(1);
            expect(before - (await balance())).toBeCloseTo(
                billed()[0].totalPrice,
                8,
            );
        }
        expect(provider.executions).toBe(1);
    },
);

const imageRequest = (key: string, prompt: string, stream: boolean) =>
    new Request(
        `https://gen.pollinations.ai/image/${prompt}?model=bytedance/seedream-4.0&width=1024&height=1024&seed=1${stream ? "&stream=true" : ""}`,
        { headers: { authorization: `Bearer ${key}` } },
    );

it("coordinates identical media requests that carry a stray stream flag", async () => {
    const owner = await createTestApiKey({ user: { packBalance: 100 } });
    const joiner = await createTestApiKey({ user: { packBalance: 100 } });
    env.REPLICATE_API_TOKEN = "workers-test-only";
    const tinybird = createMockTinybird();
    const provider = mockReplicate(true, tinybird);
    const send = vi.spyOn(env.MEDIA_LIBRARY_RECEIPTS, "send");
    const prompt = `wave5-join-${crypto.randomUUID()}`;

    // Two identical ?stream=true requests from one key racing while the
    // provider is slow: the coordinator must collapse them into one upstream
    // generation. Another account then gets the file from the cache.
    const ctxA = createExecutionContext();
    const ctxB = createExecutionContext();
    const pending = [
        worker.fetch(imageRequest(owner.key, prompt, true), env, ctxA),
        worker.fetch(imageRequest(owner.key, prompt, true), env, ctxB),
    ];
    try {
        await vi.waitFor(() => expect(provider.executions).toBe(1));
    } finally {
        provider.release();
    }
    const [a, b] = await Promise.all(pending);
    await waitOnExecutionContext(ctxA);
    await waitOnExecutionContext(ctxB);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // One identical generation: the second request must not start its own.
    expect(provider.executions).toBe(1);
    // Consume the R2-backed bodies so no storage handle outlives the test.
    expect((await a.clone().arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await b.clone().arrayBuffer()).byteLength).toBeGreaterThan(0);
    const replay = await worker.fetch(
        imageRequest(joiner.key, prompt, false),
        env,
        createExecutionContext(),
    );
    expect(replay.headers.get("X-Cache")).toBe("HIT");
    await replay.arrayBuffer();
    // On the internal account, the Legacy Image API key gets the file but
    // writes no receipt; its other keys still do.
    const legacy = await createTestApiKey({
        user: { id: INTERNAL_AUTOMATION_USER_ID, packBalance: 100 },
    });
    await env.DB.prepare("UPDATE apikey SET id = ? WHERE id = ?")
        .bind("lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz", legacy.id)
        .run();
    const bot = await createTestApiKey({ userId: INTERNAL_AUTOMATION_USER_ID });
    for (const [key, added] of [
        [legacy.key, 0],
        [bot.key, 1],
    ] as const) {
        const before = send.mock.calls.length;
        const ctx = createExecutionContext();
        const hit = await worker.fetch(
            imageRequest(key, prompt, false),
            env,
            ctx,
        );
        expect(hit.headers.get("X-Cache")).toBe("HIT");
        await hit.arrayBuffer();
        await waitOnExecutionContext(ctx);
        expect(send.mock.calls.length - before).toBe(added);
    }
    const receipts = send.mock.calls.map(([receipt]) => receipt);
    expect(receipts.map((row) => row.user_id).sort()).toEqual(
        [
            owner.userId,
            owner.userId,
            joiner.userId,
            INTERNAL_AUTOMATION_USER_ID,
        ].sort(),
    );
    expect(new Set(receipts.map((row) => row.id))).toEqual(
        new Set([a.headers.get("X-Content-Id")]),
    );
    expect(new Set(receipts.map((row) => row.stored_at))).toEqual(
        new Set([a.headers.get("X-Media-Stored-At")]),
    );
    // Fresh and cached deliveries record the model that made the file.
    expect(
        new Set(
            receipts.map(({ model, content_type }) =>
                [model, content_type].join(),
            ),
        ),
    ).toEqual(new Set([[a.headers.get("x-model-used"), "image/png"].join()]));
    expect(a.headers.get("x-model-used")).toBeTruthy();
    await provider.drain();
}, 30_000);

it("retries unconfirmed receipt batches and accepts rows held in Tinybird quarantine", async () => {
    const body = {
        user_id: "account",
        app_id: "app",
        id: "stored-image",
        stored_at: new Date().toISOString(),
        received_at: Math.floor(Date.now() / 1000),
        model: "bytedance/seedream-4.0",
        content_type: "image/png",
    };
    const batch = createMessageBatch("test-receipts", [
        { id: "receipt-1", timestamp: Date.now(), attempts: 1, body },
        { id: "receipt-2", timestamp: Date.now(), attempts: 1, body },
    ]);
    const post = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
            Response.json({ successful_rows: 0, quarantined_rows: 1 }),
        )
        .mockResolvedValueOnce(
            Response.json({ successful_rows: 1, quarantined_rows: 1 }),
        );
    await expect(worker.queue(batch, env)).rejects.toThrow(
        "complete media receipt batch",
    );
    await worker.queue(batch, env);
    for (const [url, init] of post.mock.calls) {
        expect(String(url)).toContain("name=media_library_receipts");
        expect(String(url)).toContain("wait=true");
        expect(String(init?.body)).toBe(
            [body, body].map((row) => JSON.stringify(row)).join("\n"),
        );
    }
});
