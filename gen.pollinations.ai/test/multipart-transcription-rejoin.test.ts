import {
    createExecutionContext,
    listDurableObjectIds,
    runInDurableObject,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getUserBalance } from "@shared/billing/balance.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { expect, it, onTestFinished, vi } from "vitest";
import worker from "../src/index.ts";
import { newJobCoordinatorIds } from "./helpers/generation-coordinators.ts";
import { silentWav } from "./helpers/silent-wav.ts";

it("rejoins a disconnected 50 MiB transcription and charges once", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const previousKey = env.ELEVENLABS_API_KEY;
    env.ELEVENLABS_API_KEY = "not-a-secret-workers-test-only";
    onTestFinished(() => {
        env.ELEVENLABS_API_KEY = previousKey;
    });

    const seconds = (50 * 1024 * 1024 - 44) / 32_000;
    const wav = silentWav(seconds, 32_000);
    expect(wav.size).toBe(50 * 1024 * 1024);
    const request = (signal?: AbortSignal) => {
        const form = new FormData();
        form.set("model", "elevenlabs/scribe-v2");
        form.set("file", wav);
        return new Request(
            "https://gen.pollinations.ai/v1/audio/transcriptions",
            {
                method: "POST",
                headers: { authorization: `Bearer ${key}` },
                body: form,
                signal,
            },
        );
    };
    const tinybird = createMockTinybird();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const text = "coordinator regression test";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.host === "api.elevenlabs.io") {
            expect(url.pathname).toBe("/v1/speech-to-text");
            const file = (await req.formData()).get("file");
            if (!(file instanceof File))
                throw new Error("Missing provider upload");
            expect(file.size).toBe(wav.size);
            calls++;
            await gate;
            return Response.json({
                text,
                language_code: "en",
                audio_duration_secs: seconds,
                words: [],
            });
        }
        if (url.pathname === "/v0/pipes/public_model_stats.json")
            return Response.json({ data: [] });
        const handler = tinybird.handlerMap[url.host];
        if (handler) return handler(req);
        throw new Error(`Unexpected outbound host: ${url.host}`);
    });

    const before = await getUserBalance(drizzle(env.DB), userId);
    const existing = await listDurableObjectIds(env.GENERATION_COORDINATOR);
    const abort = new AbortController();
    const first = SELF.fetch(request(abort.signal)).then(
        (response) => response.status,
        (error: Error) => error.name,
    );
    const ctx = createExecutionContext();
    let response: ReturnType<typeof worker.fetch>;
    try {
        await vi.waitFor(() => expect(calls).toBe(1), { timeout: 30_000 });
        abort.abort();
        expect(await first).toBe("AbortError");
        const ids = await newJobCoordinatorIds(existing);
        expect(ids).toHaveLength(1);
        const stub = env.GENERATION_COORDINATOR.get(ids[0]);
        response = worker.fetch(request(), env, ctx);
        // The second waiter is registered after its duplicate body is canceled.
        await vi.waitFor(
            async () =>
                expect(
                    await runInDurableObject(
                        stub,
                        (coordinator) =>
                            Reflect.get(coordinator, "waiters").size,
                    ),
                ).toBe(2),
            { timeout: 30_000 },
        );
    } finally {
        release();
    }
    const joined = await response;
    expect(joined.status).toBe(200);
    const result = await joined.json();
    expect(result).toMatchObject({ text });
    await waitOnExecutionContext(ctx);

    const cacheCtx = createExecutionContext();
    const cached = await worker.fetch(request(), env, cacheCtx);
    expect(cached.status).toBe(200);
    expect(cached.headers.get("x-cache")).toBe("HIT");
    expect(await cached.json()).toEqual(result);
    await waitOnExecutionContext(cacheCtx);
    expect(calls).toBe(1);
    const billed = tinybird.state.events.filter((event) => event.isBilledUsage);
    expect(billed).toHaveLength(1);
    expect(billed[0].totalPrice).toBeGreaterThan(0);
    const after = await getUserBalance(drizzle(env.DB), userId);
    expect(before.packBalance - after.packBalance).toBeCloseTo(
        billed[0].totalPrice,
        8,
    );
    expect(after.tierBalance).toBe(before.tierBalance);
}, 90_000);
