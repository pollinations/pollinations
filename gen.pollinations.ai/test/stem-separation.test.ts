import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { apikey } from "@shared/db/better-auth.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stemInputSeconds } from "../src/audio/stem-separation.ts";
import worker from "../src/index.ts";
import fixture from "./fixtures/stem-input.json";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const input = () =>
    new File(
        [Uint8Array.from(atob(fixture.mp3), (c) => c.charCodeAt(0))],
        "tone.mp3",
        { type: "audio/mpeg" },
    );
// Empty ZIP: the archive is returned and cached as-is, never unpacked.
const zip = new Uint8Array([80, 75, 5, 6, ...new Array(18).fill(0)]);

afterEach(teardownFetchMock);
beforeEach(async () => {
    await createFetchMock({ tinybird: createMockTinybird() }).enable(
        "tinybird",
    );
});

it("meters decoded MP3 samples without charging encoder padding", async () => {
    expect(await stemInputSeconds(input())).toBe(0.25);
});

it("rejects invalid uploaded audio before provider execution", async () => {
    await expect(
        stemInputSeconds(new File(["invalid"], "bad.mp3")),
    ).rejects.toMatchObject({ status: 400 });
});

for (const variation of ["two_stems_v1", "six_stems_v1", undefined]) {
    test(`separates ${variation ?? "default"}, meters once, and caches its archive`, async () => {
        const tinybird = createMockTinybird();
        const calls: { url: string; variation: FormDataEntryValue | null }[] =
            [];
        const mocks = createFetchMock({
            tinybird,
            elevenlabs: {
                state: {},
                reset() {},
                handlerMap: {
                    "api.elevenlabs.io": async (request) => {
                        calls.push({
                            url: request.url,
                            variation: (await request.formData()).get(
                                "stem_variation_id",
                            ),
                        });
                        return new Response(zip, {
                            headers: { "content-type": "application/zip" },
                        });
                    },
                },
            },
        });
        await mocks.enable("elevenlabs", "tinybird");
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 1 },
            allowedModels: ["elevenlabs/stem-separation"],
        });
        const bindings = withInlineGenerationCoordinator({
            ...env,
            ELEVENLABS_API_KEY: "test",
        });
        const form = new FormData();
        form.set("model", "elevenlabs/stem-separation");
        form.set("file", input());
        if (variation) form.set("stem_variation_id", variation);
        async function run() {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://gen.pollinations.ai/alpha/audio/stem-separation",
                    {
                        method: "POST",
                        headers: { Authorization: `Bearer ${key}` },
                        body: form,
                    },
                ),
                bindings,
                ctx,
            );
            const body = new Uint8Array(await response.arrayBuffer());
            await waitOnExecutionContext(ctx);
            return { response, body };
        }
        const first = await run();
        expect(first.response.status).toBe(200);
        expect(first.response.headers.get("content-type")).toBe(
            "application/zip",
        );
        expect(first.response.headers.get("x-usage-prompt-audio-seconds")).toBe(
            "0.25",
        );
        expect(first.body).toEqual(zip);
        const cached = await run();
        expect(cached.response.status).toBe(200);
        expect(cached.response.headers.get("x-cache")).toBe("HIT");
        expect(cached.response.headers.get("content-disposition")).toContain(
            "stems.zip",
        );
        expect(cached.body).toEqual(zip);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(
            "https://api.elevenlabs.io/v1/music/stem-separation?output_format=mp3_44100_128",
        );
        expect(calls[0].variation).toBe(variation ?? "six_stems_v1");
        const billed = tinybird.state.events.filter((e) => e.isBilledUsage);
        expect(billed).toHaveLength(1);
        const rate = variation === "two_stems_v1" ? 0.0025 : 0.005;
        expect(billed[0]).toMatchObject({
            modelUsed: "elevenlabs/stem-separation",
            modelProviderUsed: "elevenlabs",
            tokenCountPromptAudioSeconds: 0.25,
            tokenPricePromptAudioSeconds: rate,
            totalCost: rate * 0.25,
            totalPrice: rate * 0.25,
        });
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(balance.packBalance).toBeCloseTo(1 - rate * 0.25, 10);
    });
}

test("never bills less than the stems ElevenLabs returns", async () => {
    // 10 s of two 128 kbps stems plus headers, whatever the upload claims.
    const mocks = createFetchMock({
        tinybird: createMockTinybird(),
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": async () =>
                    new Response(zip, {
                        headers: {
                            "content-type": "application/zip",
                            "content-length": String(2 * 1000 + 10 * 32_000),
                        },
                    }),
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const { key } = await createTestApiKey({
        user: { packBalance: 1 },
        allowedModels: ["elevenlabs/stem-separation"],
    });
    const form = new FormData();
    form.set("file", input());
    form.set("stem_variation_id", "two_stems_v1");
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: form,
        }),
        withInlineGenerationCoordinator({ ...env, ELEVENLABS_API_KEY: "test" }),
        ctx,
    );
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("10");
});

test("requires purchased balance", async ({ apiKey }) => {
    const form = new FormData();
    form.set("file", input());
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
        }),
        withInlineGenerationCoordinator(env),
        createExecutionContext(),
    );
    expect(response.status).toBe(402);
});

test("rejects a non-ZIP upstream response without billing or caching it", async () => {
    const tinybird = createMockTinybird();
    let calls = 0;
    const mocks = createFetchMock({
        tinybird,
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": async () => {
                    calls++;
                    return new Response(new Uint8Array([255, 251]), {
                        headers: { "content-type": "audio/mpeg" },
                    });
                },
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        allowedModels: ["elevenlabs/stem-separation"],
    });
    const bindings = withInlineGenerationCoordinator({
        ...env,
        ELEVENLABS_API_KEY: "test",
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
        const form = new FormData();
        form.set("file", input());
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://gen.pollinations.ai/alpha/audio/stem-separation",
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${key}` },
                    body: form,
                },
            ),
            bindings,
            ctx,
        );
        expect(response.status).toBe(502);
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
        // A cached audio body would be served without a second upstream call.
        expect(calls).toBe(attempt);
    }
    expect(tinybird.state.events.filter((e) => e.isBilledUsage)).toHaveLength(
        0,
    );
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBe(1);
});

test("enforces model permissions", async () => {
    const { key } = await createTestApiKey({
        user: { packBalance: 1 },
        allowedModels: ["text"],
    });
    const form = new FormData();
    form.set("file", input());
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: form,
        }),
        withInlineGenerationCoordinator(env),
        createExecutionContext(),
    );
    expect(response.status).toBe(403);
});

for (const invalid of ["variation", "file", "wrong-endpoint"]) {
    test(`rejects invalid ${invalid}`, async ({ paidApiKey }) => {
        const form = new FormData();
        form.set("model", "elevenlabs/stem-separation");
        if (invalid !== "file") form.set("file", input());
        if (invalid === "variation")
            form.set("stem_variation_id", "four_stems_v1");
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                `https://gen.pollinations.ai/${invalid === "wrong-endpoint" ? "v1/audio/speech" : "alpha/audio/stem-separation"}`,
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                    body: form,
                },
            ),
            withInlineGenerationCoordinator(env),
            ctx,
        );
        expect(response.status).toBe(400);
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
    });
}

test("retries a repeated stem-separation list and bills only the successful attempt", async () => {
    const tinybird = createMockTinybird();
    let calls = 0;
    const mocks = createFetchMock({
        tinybird,
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": async (request) => {
                    const form = await request.formData();
                    expect(form.get("file")).toBeInstanceOf(File);
                    expect(form.get("stem_variation_id")).toBe("two_stems_v1");
                    calls++;
                    if (calls === 1)
                        return new Response("unavailable", { status: 503 });
                    return new Response(zip, {
                        headers: { "content-type": "application/zip" },
                    });
                },
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const { key, id, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        allowedModels: ["elevenlabs/stem-separation"],
        pollenBudget: 1,
    });
    const form = new FormData();
    form.set("model", "elevenlabs/stem-separation,elevenlabs/stem-separation");
    form.set("file", input());
    form.set("stem_variation_id", "two_stems_v1");
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: form,
        }),
        withInlineGenerationCoordinator({ ...env, ELEVENLABS_API_KEY: "test" }),
        ctx,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("0.25");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(zip);
    await waitOnExecutionContext(ctx);
    expect(calls).toBe(2);
    expect(tinybird.state.events).toHaveLength(2);
    expect(tinybird.state.events).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
                modelUsed: "elevenlabs/stem-separation",
                responseStatus: 503,
                isBilledUsage: false,
                isFinal: false,
            }),
            expect.objectContaining({
                modelUsed: "elevenlabs/stem-separation",
                modelProviderUsed: "elevenlabs",
                responseStatus: 200,
                isBilledUsage: true,
                isFinal: true,
                tokenCountPromptAudioSeconds: 0.25,
                tokenPricePromptAudioSeconds: 0.0025,
                totalPrice: 0.0025 * 0.25,
            }),
        ]),
    );
    const db = drizzle(env.DB);
    expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
        1 - 0.0025 * 0.25,
        10,
    );
    const [storedKey] = await db.select().from(apikey).where(eq(apikey.id, id));
    expect(storedKey.pollenBalance).toBeCloseTo(1 - 0.0025 * 0.25, 10);
});

function silentWav(seconds: number, sampleRate = 800): File {
    const dataSize = seconds * sampleRate;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const write = (offset: number, value: string) => {
        for (let i = 0; i < value.length; i++) {
            view.setUint8(offset + i, value.charCodeAt(i));
        }
    };
    write(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    write(36, "data");
    view.setUint32(40, dataSize, true);
    return new File([buffer], "tone.wav", { type: "audio/wav" });
}

test("sizes stem-separation holds from input audio duration and variation before calling ElevenLabs", async () => {
    let calls = 0;
    const mocks = createFetchMock({
        tinybird: createMockTinybird(),
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": async () => {
                    calls++;
                    return new Response(zip, {
                        headers: { "content-type": "application/zip" },
                    });
                },
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        ELEVENLABS_API_KEY: "test",
    });

    const tinyBalance = await createTestApiKey({
        user: { packBalance: 0.00124999 },
        allowedModels: ["elevenlabs/stem-separation"],
    });
    const sixShort = new FormData();
    sixShort.set("file", input());
    const shortRefusal = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${tinyBalance.key}` },
            body: sixShort,
        }),
        bindings,
        createExecutionContext(),
    );
    expect(shortRefusal.status).toBe(402);
    expect(calls).toBe(0);

    const twoStemBalance = await createTestApiKey({
        user: { packBalance: 0.15 },
        allowedModels: ["elevenlabs/stem-separation"],
    });
    const wav = silentWav(60);
    const sixLong = new FormData();
    sixLong.set("file", wav);
    const longRefusal = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${twoStemBalance.key}` },
            body: sixLong,
        }),
        bindings,
        createExecutionContext(),
    );
    expect(longRefusal.status).toBe(402);
    expect(calls).toBe(0);

    const twoLong = new FormData();
    twoLong.set("file", silentWav(60));
    twoLong.set("stem_variation_id", "two_stems_v1");
    const ctx = createExecutionContext();
    const allowed = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/audio/stem-separation", {
            method: "POST",
            headers: { Authorization: `Bearer ${twoStemBalance.key}` },
            body: twoLong,
        }),
        bindings,
        ctx,
    );
    expect(allowed.status).toBe(200);
    await allowed.arrayBuffer();
    await waitOnExecutionContext(ctx);
    expect(calls).toBe(1);
    expect(
        (await getUserBalance(drizzle(env.DB), twoStemBalance.userId))
            .packBalance,
    ).toBe(0);
});

test("sizes voice and transcription holds from the uploaded audio's duration", async () => {
    let calls = 0;
    const provider = async () => {
        calls++;
        return new Response(new Uint8Array([255, 251]), {
            headers: { "content-type": "audio/mpeg", "character-cost": "12" },
        });
    };
    const mocks = createFetchMock({
        tinybird: createMockTinybird(),
        providers: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": provider,
                "oai.endpoints.kepler.ai.cloud.ovh.net": provider,
            },
        },
    });
    await mocks.enable("providers", "tinybird");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        ELEVENLABS_API_KEY: "test",
    });
    const send = async (path: string, key: string, file: File) => {
        const form = new FormData();
        form.set("file", file);
        // Only stem separation reads this field; it must not switch off the
        // estimate elsewhere.
        form.set("stem_variation_id", "invalid");
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: "POST",
                headers: { Authorization: `Bearer ${key}` },
                body: form,
            }),
            bindings,
            ctx,
        );
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
        return response.status;
    };

    // An hour lists at $7.20 for voice tools and $0.163 for Whisper, all above
    // a $0.15 balance, so none reaches the provider.
    for (const [path, model] of [
        ["/v1/audio/voice-isolator", "elevenlabs/voice-isolator"],
        ["/v1/audio/voice-changer", "elevenlabs/eleven-multilingual-sts-v2"],
        ["/v1/audio/transcriptions", "openai/whisper-large-v3"],
    ]) {
        const { key } = await createTestApiKey({
            user: { packBalance: 0.15 },
            allowedModels: [model],
        });
        expect(await send(path, key, silentWav(3600)), path).toBe(402);
    }
    expect(calls).toBe(0);

    // A file without a readable duration is never refused for lacking an
    // estimate: it keeps the usual unsized hold.
    const { key } = await createTestApiKey({
        user: { packBalance: 0.15 },
        allowedModels: ["elevenlabs/voice-isolator"],
    });
    expect(
        await send(
            "/v1/audio/voice-isolator",
            key,
            new File(["not audio"], "clip.mp4", { type: "video/mp4" }),
        ),
    ).toBe(200);
    expect(calls).toBe(1);
});
