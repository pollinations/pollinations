import {
    createExecutionContext,
    listDurableObjectIds,
    runInDurableObject,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getUserBalance } from "@shared/billing/balance.ts";
import { settleWalletHold } from "@shared/billing/wallet-holds.ts";
import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GenerationJob } from "@/middleware/generation-deduplication.ts";
import { cleanAudio } from "../src/audio/clean-audio.ts";
import {
    cleanupDubs,
    DUBBING_GUARD,
    reportDubbingReview,
} from "../src/audio/dubbing.ts";
import { GenerationCoordinatorV2 } from "../src/durable-objects/GenerationCoordinator.ts";
import worker from "../src/index.ts";
import { newJobCoordinatorIds } from "./helpers/generation-coordinators.ts";
import { silentWav } from "./helpers/silent-wav.ts";

const MODEL = "elevenlabs/dubbing-v2.5";
const PER_SECOND = AUDIO_SERVICES[MODEL].cost.promptAudioSeconds;
const FLAC = new TextEncoder().encode("fLaC dubbed audio");
const PROJECT = "/v1/dubbing/project/proj_1";
const LANGUAGE = `${PROJECT}/language/lang_1`;
const guard = () => env.GENERATION_COORDINATOR.getByName(DUBBING_GUARD);
/** Runs SQL on the guard, as a maintainer does in Cloudflare Data Studio. */
const guardSql = (query: string) =>
    runInDurableObject(guard(), (_, state) =>
        state.storage.sql.exec(query).toArray(),
    );
const resetPause = () =>
    guardSql("UPDATE dubbing_review SET resolved = 1 WHERE kind = 'pause'");
const isPaused = async () => (await guard().dubbingReview()).paused;

beforeEach(async () => {
    // Every test uses the same project ID, and the guard outlives a test.
    await guard().dubbingReview();
    await guardSql("DELETE FROM dubbing_review");
    const previous = env.ELEVENLABS_API_KEY;
    env.ELEVENLABS_API_KEY = "not-a-secret-workers-test-only";
    return () => {
        env.ELEVENLABS_API_KEY = previous;
        vi.restoreAllMocks();
    };
});

/** An ElevenLabs double with one project. Tests change `upstream` as they go. */
function mockElevenLabs() {
    const tinybird = createMockTinybird();
    const upstream = {
        calls: [] as string[],
        form: undefined as FormData | undefined,
        completed: true,
        down: false,
        refuses: false,
        tinybird: undefined as
            | "refuses"
            | "stores"
            | "uncertain"
            | "accepted"
            | "quarantined"
            | undefined,
        lookup: undefined as (() => Response) | undefined,
        wait: null as string | null,
        writes: 0,
        lookups: 0,
        purchaseSeconds: null as number | null,
        seconds: 2,
        error: undefined as { code: string; message: string } | undefined,
        create: undefined as (() => Response) | undefined,
        download: undefined as (() => Response) | undefined,
        count: (call: string) =>
            upstream.calls.filter((made) => made === call).length,
    };
    const project = (seconds: number | null = upstream.seconds) => ({
        project_id: "proj_1",
        status: upstream.error ? "failed" : "ready",
        reference: upstream.form?.get("reference"),
        media: { duration_s: seconds },
        language_ids: ["lang_1"],
        error: upstream.error ?? null,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.host === "storage.test") {
            upstream.calls.push("download");
            return (
                upstream.download?.() ??
                new Response(FLAC, {
                    headers: { "content-length": String(FLAC.length) },
                })
            );
        }
        if (url.host === "api.elevenlabs.io") {
            upstream.calls.push(`${request.method} ${url.pathname}`);
            if (upstream.down) return new Response(null, { status: 503 });
            if (upstream.refuses && request.method === "GET")
                return new Response(null, { status: 404 });
            if (request.method === "DELETE")
                return new Response(null, { status: 204 });
            if (request.method === "POST") {
                upstream.form = await request.formData();
                return (
                    upstream.create?.() ??
                    Response.json(project(upstream.purchaseSeconds), {
                        status: 201,
                    })
                );
            }
            if (url.pathname === PROJECT) return Response.json(project());
            if (url.pathname === LANGUAGE)
                return Response.json({
                    status: upstream.error
                        ? "failed"
                        : upstream.completed
                          ? "completed"
                          : "queued",
                    outputs: { lossless_audio: "https://storage.test/dub" },
                    error: upstream.error && {
                        code: "project_failed",
                        message: "See the project.",
                    },
                });
            return Response.json({ projects: [project()] });
        }
        if (url.pathname.startsWith("/internal/generation/"))
            return worker.fetch(request, env, createExecutionContext());
        if (url.pathname === "/v0/pipes/public_model_stats.json")
            return Response.json({ data: [] });
        const handler = tinybird.handlerMap[url.host];
        if (url.pathname === "/v0/pipes/generation_event_recorded.json") {
            upstream.lookups++;
            if (upstream.lookup) return upstream.lookup();
            if (upstream.tinybird) return new Response(null, { status: 503 });
        }
        if (handler) {
            if (url.searchParams.get("name") === "generation_event_v2") {
                upstream.writes++;
                upstream.wait = url.searchParams.get("wait");
            }
            if (!upstream.tinybird) return handler(request);
            if (upstream.tinybird === "refuses")
                return new Response(null, { status: 503 });
            if (upstream.tinybird === "accepted")
                return new Response(null, { status: 202 });
            if (upstream.tinybird === "quarantined")
                return Response.json({
                    successful_rows: 0,
                    quarantined_rows: 1,
                });
            if (upstream.tinybird === "stores") await handler(request);
            throw new Error("Network connection lost.");
        }
        throw new Error(`Unexpected outbound host: ${url.host}`);
    });
    const billed = () =>
        tinybird.state.events.filter((event) => event.isBilledUsage);
    return { upstream, billed };
}

function dubRequest(
    key: string,
    fields: Record<string, string | File | undefined> = {},
    signal?: AbortSignal,
) {
    const form = new FormData();
    for (const [name, value] of Object.entries({
        model: MODEL,
        target_language: "es",
        file: silentWav(2, 8000),
        ...fields,
    }))
        if (value !== undefined) form.set(name, value);
    return new Request("https://gen.pollinations.ai/v1/audio/voice-changer", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal,
    });
}

const balanceOf = async (userId: string) =>
    (await getUserBalance(drizzle(env.DB), userId)).packBalance;
const holdsOf = (userId: string) =>
    drizzle(env.DB).all<{ id: string; amount: number }>(
        sql`SELECT id, amount FROM wallet_hold WHERE user_id = ${userId}`,
    );

async function send(request: Request) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    const body = await response.bytes();
    await waitOnExecutionContext(ctx);
    return { response, body, text: new TextDecoder().decode(body) };
}

describe("ElevenLabs Dubbing", () => {
    const other = "elevenlabs/eleven-voice-changer-v2";
    it.each([
        [{ target_language: undefined }, "requires target_language"],
        [{ target_language: "" }, "requires target_language"],
        [{ model: undefined }, `target_language requires the ${MODEL}`],
        [{ model: other }, `target_language requires the ${MODEL}`],
        [{ model: `${MODEL},${MODEL}` }, "cannot be combined"],
        [{ model: `${other},${MODEL}` }, "cannot be combined"],
        [{ voice: "alloy" }, "takes no voice"],
        [{ mode: "speech" }, "takes no mode"],
        [{ response_format: "mp3" }, "returns flac"],
        [{ file: undefined }, "Missing required audio file"],
        [{ file: new File(["fLaC"], "a.flac") }, "valid WAV or MP3"],
        [{ file: silentWav(601, 8000) }, "10 minutes or shorter"],
    ])(
        "refuses %o before any hold or provider call",
        async (fields, message) => {
            const { upstream, billed } = mockElevenLabs();
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const { response, text } = await send(dubRequest(key, fields));
            expect(response.status).toBe(400);
            expect(text).toContain(message);
            expect(upstream.calls).toEqual([]);
            expect(billed()).toEqual([]);
            expect(await holdsOf(userId)).toEqual([]);
            expect(await balanceOf(userId)).toBe(100);
        },
    );

    it("refuses a wallet that cannot pay for the measured length", async () => {
        const { upstream } = mockElevenLabs();
        const { key } = await createTestApiKey({
            user: { packBalance: PER_SECOND * 60 - 0.01 },
        });
        const { response } = await send(
            dubRequest(key, { file: silentWav(60, 8000) }),
        );
        expect(response.status).toBe(402);
        expect(upstream.calls).toEqual([]);
    });

    it("caps a duration overrun and pauses only new purchases until reset", async () => {
        const { upstream, billed } = mockElevenLabs();
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const other = await createTestApiKey({ user: { packBalance: 100 } });
        // The purchase reports the overrun, but the next poll omits duration.
        upstream.purchaseSeconds = 12;
        upstream.seconds = 0;
        vi.spyOn(
            GenerationCoordinatorV2.prototype,
            "addDubbingReview",
        ).mockRejectedValueOnce(new Error("Connection lost"));
        const first = await send(dubRequest(key));
        expect(first.response.status).toBe(200);
        await vi.waitFor(() => expect(billed()).toHaveLength(1));
        expect(billed()[0].totalCost).toBeCloseTo(PER_SECOND * 12, 8);
        expect(billed()[0].totalPrice).toBeCloseTo(PER_SECOND * 2, 8);
        expect(await balanceOf(userId)).toBeCloseTo(100 - PER_SECOND * 2, 6);
        expect(
            (await send(dubRequest(key))).response.headers.get("x-cache"),
        ).toBe("HIT");
        const another = () =>
            send(dubRequest(other.key, { target_language: "de" }));
        await vi.waitFor(async () => expect(await isPaused()).toBe(true), {
            timeout: 10_000,
        });
        expect((await another()).response.status).toBe(503);
        expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
        expect(await balanceOf(other.userId)).toBe(100);
        expect(await holdsOf(other.userId)).toEqual([]);
        await resetPause();
        upstream.purchaseSeconds = null;
        upstream.seconds = 2.1;
        expect((await another()).response.status).toBe(200);
        expect(await isPaused()).toBe(false);
        expect(upstream.count("POST /v1/dubbing/project")).toBe(2);
        await vi.waitFor(() => {
            expect(billed()).toHaveLength(2);
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(2);
        });
    }, 30_000);

    it.each(["truncated", "unavailable"])(
        "buys one dub for a disconnected, rejoined and broken-download request (%s)",
        async (failure) => {
            const { upstream, billed } = mockElevenLabs();
            upstream.completed = false;
            upstream.seconds = 1.99;
            let firstDownload = 0;
            upstream.download = () => {
                // An outage lasts longer than three immediate store attempts.
                firstDownload ||= Date.now();
                if (Date.now() - firstDownload >= 4000)
                    return new Response(FLAC, {
                        headers: { "content-length": String(FLAC.length) },
                    });
                if (failure === "unavailable")
                    return new Response(null, { status: 503 });
                // Ends before the length it promised.
                return new Response(FLAC.slice(0, 4), {
                    headers: { "content-length": String(FLAC.length) },
                });
            };
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const abort = new AbortController();
            const first = SELF.fetch(dubRequest(key, {}, abort.signal)).then(
                (response) => response.status,
                (error: Error) => error.name,
            );
            await vi.waitFor(
                () =>
                    expect(upstream.count(`GET ${LANGUAGE}`)).toBeGreaterThan(
                        0,
                    ),
                { timeout: 15_000 },
            );
            expect(await holdsOf(userId)).toEqual([
                expect.objectContaining({
                    amount: expect.closeTo(PER_SECOND * 2, 6),
                }),
            ]);
            abort.abort();
            expect(await first).toBe("AbortError");
            expect(await newJobCoordinatorIds(existing)).toHaveLength(1);
            const joined = send(dubRequest(key));
            upstream.completed = true;
            const { response, body } = await joined;
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("audio/flac");
            expect(body).toEqual(FLAC);
            expect(upstream.count("download")).toBe(2);

            const cached = await send(dubRequest(key));
            expect(cached.response.headers.get("x-cache")).toBe("HIT");
            expect(cached.body).toEqual(FLAC);

            expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
            await vi.waitFor(() =>
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
            );
            expect(upstream.form?.get("model_id")).toBe("dubbing_v2.5");
            expect(upstream.form?.get("target_language")).toBe("es");
            const sent = upstream.form?.get("file") as File;
            expect(sent.name).toBe("audio.wav");
            expect(sent.size).toBe(8258 + 2 * 8000 * 4);

            // The provider's own seconds, not ours, are billed.
            await vi.waitFor(() => expect(billed()).toHaveLength(1));
            expect(billed()[0]).toMatchObject({ modelUsed: MODEL });
            expect(billed()[0].totalPrice).toBeCloseTo(PER_SECOND * 1.99, 8);
            await vi.waitFor(async () =>
                expect(await holdsOf(userId)).toEqual([]),
            );
            expect(await balanceOf(userId)).toBeCloseTo(
                100 - PER_SECOND * 1.99,
                6,
            );
        },
        60_000,
    );

    /** Waits until the running request saved its dub, and returns its job. */
    async function savedJob(existing: DurableObjectId[]) {
        let id!: DurableObjectId;
        let job!: GenerationJob;
        await vi.waitFor(
            async () => {
                [id] = await newJobCoordinatorIds(existing);
                const stored = await runInDurableObject(
                    env.GENERATION_COORDINATOR.get(id),
                    (_, state) => state.storage.get<GenerationJob>("job"),
                );
                expect(stored?.providerJob?.id).toBe("proj_1/lang_1");
                job = stored as GenerationJob;
            },
            { timeout: 15_000 },
        );
        return { id, job };
    }
    it("stops retrying a broken download at the job deadline and deletes the project", async () => {
        const { upstream, billed } = mockElevenLabs();
        upstream.download = () => new Response(null, { status: 503 });
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const existing = await listDurableObjectIds(env.GENERATION_COORDINATOR);
        const sent = send(dubRequest(key));
        const { id, job } = await savedJob(existing);
        // The first download fails after the hour for this purchase has elapsed.
        await runInDurableObject(
            env.GENERATION_COORDINATOR.get(id),
            (_, state) =>
                state.storage.put("job", {
                    ...job,
                    admittedAt: Date.now() - 61 * 60_000,
                }),
        );
        expect((await sent).response.status).toBe(503);
        await vi.waitFor(() =>
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
        );
        expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
        expect(upstream.count("download")).toBe(1);
        expect(billed()).toEqual([]);
        expect(await balanceOf(userId)).toBe(100);
    }, 20_000);

    const interrupt = (id: DurableObjectId) =>
        expect(
            runInDurableObject(env.GENERATION_COORDINATOR.get(id), (_, state) =>
                state.abort("test interruption"),
            ),
        ).rejects.toThrow("test interruption");
    const runAlarm = (id: DurableObjectId) =>
        runInDurableObject(env.GENERATION_COORDINATOR.get(id), (coordinator) =>
            coordinator.alarm(),
        );

    /** Fails every call that lists a review, until the guard is back. */
    function takeGuardDown() {
        const list = GenerationCoordinatorV2.prototype.addDubbingReview;
        const state = { down: true, calls: 0 };
        vi.spyOn(
            GenerationCoordinatorV2.prototype,
            "addDubbingReview",
        ).mockImplementation(async function (
            this: GenerationCoordinatorV2,
            ...row
        ) {
            state.calls++;
            if (state.down) throw new Error("Connection lost");
            return list.apply(this, row);
        });
        return state;
    }
    const PAUSE = "after:pause:proj_1/lang_1";
    const savedPause = (id: DurableObjectId) =>
        runInDurableObject(env.GENERATION_COORDINATOR.get(id), (_, state) =>
            state.storage.get<{ since: number }>(PAUSE),
        );

    it("delivers a dub at once and pauses new ones when the guard is back, even a week later", async () => {
        const { upstream, billed } = mockElevenLabs();
        upstream.seconds = 12;
        const guardState = takeGuardDown();
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const existing = await listDurableObjectIds(env.GENERATION_COORDINATOR);
        const sent = send(dubRequest(key));
        const { id } = await savedJob(existing);
        const { response, body } = await sent;
        expect(response.status).toBe(200);
        expect(body).toEqual(FLAC);
        // The first look at the finished dub delivers it.
        expect(upstream.count(`GET ${PROJECT}`)).toBe(1);
        await vi.waitFor(() => {
            expect(billed()).toHaveLength(1);
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1);
        });
        expect(await balanceOf(userId)).toBeCloseTo(100 - PER_SECOND * 2, 6);

        const age = async (ms: number) => {
            const pause = await savedPause(id);
            expect(pause).toBeDefined();
            await runInDurableObject(
                env.GENERATION_COORDINATOR.get(id),
                (_, state) =>
                    state.storage.put(PAUSE, {
                        ...pause,
                        since: Date.now() - ms,
                    }),
            );
            const { calls } = guardState;
            await runAlarm(id);
            expect(guardState.calls).toBe(calls + 1);
        };
        await age(61 * 60_000);
        await age(8 * 86400_000);
        expect(await isPaused()).toBe(false);
        const late = await savedPause(id);

        guardState.down = false;
        await runAlarm(id);
        expect(await isPaused()).toBe(true);
        expect(await savedPause(id)).toBeUndefined();

        // A retry whose first answer was lost must not undo the reset.
        await resetPause();
        await runInDurableObject(
            env.GENERATION_COORDINATOR.get(id),
            (_, state) => state.storage.put(PAUSE, late),
        );
        await runAlarm(id);
        expect(await savedPause(id)).toBeUndefined();
        expect(await isPaused()).toBe(false);
        expect(billed()).toHaveLength(1);
        expect(await balanceOf(userId)).toBeCloseTo(100 - PER_SECOND * 2, 6);
    }, 60_000);

    it.each([
        ["is interrupted", 1],
        ["fails", 0],
        ["gets a refused status check", 0],
    ])(
        "keeps the pause for later when the dub %s",
        async (ending, dubs) => {
            const { upstream, billed } = mockElevenLabs();
            upstream.completed = false;
            upstream.seconds = 12;
            const guardState = takeGuardDown();
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            SELF.fetch(dubRequest(key)).catch(() => {});
            const { id } = await savedJob(existing);
            await vi.waitFor(
                async () => expect(await savedPause(id)).toBeDefined(),
                { timeout: 15_000 },
            );
            if (ending === "fails")
                upstream.error = { code: "internal_error", message: "Failed" };
            else if (ending === "is interrupted") {
                await interrupt(id);
                upstream.completed = true;
                await runAlarm(id);
            } else upstream.refuses = true;
            await vi.waitFor(
                () => expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
                { timeout: 15_000 },
            );
            expect(await isPaused()).toBe(false);
            guardState.down = false;
            await runAlarm(id);
            expect(await isPaused()).toBe(true);
            await vi.waitFor(() => expect(billed()).toHaveLength(dubs));
            expect(await holdsOf(userId)).toEqual([]);
            expect(await balanceOf(userId)).toBeCloseTo(
                100 - dubs * PER_SECOND * 2,
                6,
            );
        },
        60_000,
    );

    it("resumes an already bought dub despite a pause and another job's cache entry", async () => {
        const { upstream, billed } = mockElevenLabs();
        upstream.completed = false;
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const existing = await listDurableObjectIds(env.GENERATION_COORDINATOR);
        SELF.fetch(dubRequest(key)).catch(() => {});
        const { id, job } = await savedJob(existing);
        await interrupt(id);
        await guard().addDubbingReview("other_project", "pause", "{}");
        await env.MEDIA.putStream(
            job.cache.key,
            new Blob(["other"]).stream(),
            5,
            new Headers({ "content-type": "audio/flac" }),
            "another_project/lang_1",
        );
        const polls = upstream.count(`GET ${LANGUAGE}`);
        const resumed = runAlarm(id);
        await vi.waitFor(
            () =>
                expect(upstream.count(`GET ${LANGUAGE}`)).toBeGreaterThan(
                    polls + 1,
                ),
            { timeout: 15_000 },
        );
        expect(await holdsOf(userId)).toEqual([
            {
                id: job.providerJob?.hold?.id,
                amount: expect.closeTo(PER_SECOND * 2, 6),
            },
        ]);
        upstream.completed = true;
        await resumed;

        const cached = await send(dubRequest(key));
        expect(cached.response.headers.get("x-cache")).toBe("HIT");
        expect(cached.body).toEqual(FLAC);
        expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
        await vi.waitFor(() => expect(billed()).toHaveLength(1));
        expect(await balanceOf(userId)).toBeCloseTo(100 - PER_SECOND * 2, 6);
        expect(await holdsOf(userId)).toEqual([]);
        await vi.waitFor(() =>
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
        );
    }, 60_000);

    /** Production runs each step behind the public origin, over RPC. */
    function useOrigin() {
        env.GENERATION_EXECUTION_ORIGIN = "https://gen.pollinations.ai";
        onTestFinished(() => {
            env.GENERATION_EXECUTION_ORIGIN = undefined;
        });
    }

    it.each([
        ["before its debit", false, false],
        ["before its debit, behind the origin", false, true],
        ["between its debit and the end of its job", true, false],
        ["between its debit and the end, behind the origin", true, true],
    ])(
        "bills a stored dub once, without ElevenLabs, when interrupted %s",
        async (_, debited, origin) => {
            if (origin) useOrigin();
            const { upstream, billed } = mockElevenLabs();
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const price = PER_SECOND * 2;
            // Only polling reveals this overrun. Recovery must keep the cap.
            upstream.seconds = 12;
            const db = drizzle(env.DB);
            // The debit removes the hold, so this fails all of it.
            await db.run(
                sql.raw(
                    `CREATE TRIGGER block_debit BEFORE DELETE ON wallet_hold WHEN OLD.user_id = '${userId}' BEGIN SELECT RAISE(ABORT, 'debit blocked'); END`,
                ),
            );
            const unblock = () =>
                db.run(sql`DROP TRIGGER IF EXISTS block_debit`);
            onTestFinished(async () => {
                await unblock();
            });
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            SELF.fetch(dubRequest(key)).catch(() => {});
            const { id, job } = await savedJob(existing);
            await vi.waitFor(
                async () =>
                    expect(await env.MEDIA.has(job.cache.key)).toBe(true),
                { timeout: 15_000 },
            );
            // Long enough for the blocked debit to fail and be tried again.
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            expect(billed()).toEqual([]);
            expect(await balanceOf(userId)).toBe(100);
            expect(await holdsOf(userId)).toHaveLength(1);
            expect(await isPaused()).toBe(true);
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(0);
            await interrupt(id);

            upstream.down = true;
            upstream.calls.length = 0;
            // A failed debit must keep the original reservation for the next retry.
            await runAlarm(id);
            expect(await holdsOf(userId)).toEqual([
                {
                    id: job.providerJob?.hold?.id,
                    amount: expect.closeTo(price, 6),
                },
            ]);
            expect(billed()).toEqual([]);
            await unblock();
            if (debited)
                await settleWalletHold(
                    db,
                    userId,
                    job.providerJob?.hold?.id ?? "",
                    price,
                );
            await runAlarm(id);
            await vi.waitFor(() => expect(billed()).toHaveLength(1));
            expect(billed()[0]).toMatchObject({
                modelUsed: MODEL,
                requestId: job.requestId,
                selectedMeterSlug: "v1:meter:pack",
            });
            expect(billed()[0].totalPrice).toBeCloseTo(price, 8);
            expect(billed()[0].totalCost).toBeCloseTo(
                PER_SECOND * upstream.seconds,
                8,
            );
            expect(await balanceOf(userId)).toBeCloseTo(100 - price, 6);
            expect(await holdsOf(userId)).toEqual([]);
            expect(
                upstream.calls.filter((call) => !call.startsWith("DELETE")),
            ).toEqual([]);

            const cached = await send(dubRequest(key));
            expect(cached.response.headers.get("x-cache")).toBe("HIT");
            expect(cached.body).toEqual(FLAC);
            expect(billed()).toHaveLength(1);
            await vi.waitFor(() =>
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
            );
        },
        60_000,
    );

    it.each([
        ["saving", false],
        ["saving", true],
        ["ending", false],
        ["ending", true],
    ] as const)(
        "delivers and bills once when the answer to %s the job is lost, origin=%s",
        async (step, origin) => {
            if (origin) useOrigin();
            const { upstream, billed } = mockElevenLabs();
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            let lost = 0;
            const update = GenerationCoordinatorV2.prototype.updateProviderJob;
            vi.spyOn(
                GenerationCoordinatorV2.prototype,
                "updateProviderJob",
            ).mockImplementation(async function (
                this: GenerationCoordinatorV2,
                ...args
            ) {
                const saved = await update.apply(this, args);
                if (lost || (args[2] ? "saving" : "ending") !== step)
                    return saved;
                lost++;
                throw new Error("Network connection lost.");
            });
            const { response, body } = await send(dubRequest(key));
            expect(lost).toBe(1);
            expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
            expect(response.status).toBe(200);
            expect(body).toEqual(FLAC);
            await vi.waitFor(() =>
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
            );
            expect(billed()).toHaveLength(1);
            expect(billed()[0].totalPrice).toBeCloseTo(PER_SECOND * 2, 8);
            expect(await balanceOf(userId)).toBeCloseTo(
                100 - PER_SECOND * 2,
                6,
            );
            expect(await holdsOf(userId)).toEqual([]);
        },
        30_000,
    );

    it.each([
        "refuses",
        "stores",
        "uncertain",
        "accepted",
        "quarantined",
    ] as const)(
        "retries deletion and reconciles the billing event (Tinybird outcome: %s)",
        async (failure) => {
            const { upstream, billed } = mockElevenLabs();
            const { key } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            upstream.download = () => {
                upstream.down = true;
                upstream.tinybird = failure;
                return new Response(FLAC, {
                    headers: { "content-length": String(FLAC.length) },
                });
            };
            const sent = send(dubRequest(key));
            const { id } = await savedJob(existing);
            expect((await sent).response.status).toBe(200);
            const inStorage = <T>(
                use: (storage: DurableObjectStorage) => Promise<T>,
            ) =>
                runInDurableObject(
                    env.GENERATION_COORDINATOR.get(id),
                    (_, state) => use(state.storage),
                );
            const stored = () =>
                inStorage(async (storage) => ({
                    keys: [...(await storage.list()).keys()],
                    alarm: await storage.getAlarm(),
                }));
            // Lets the time pass that a sent event gets to appear.
            const wait = () =>
                inStorage(async (storage) => {
                    for (const [key, value] of await storage.list<{
                        sentAt?: number;
                    }>())
                        if (value.sentAt)
                            await storage.put(key, {
                                ...value,
                                sentAt: value.sentAt - 5 * 60_000,
                            });
                });
            await vi.waitFor(async () => {
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1);
                const { keys, alarm } = await stored();
                expect(keys).toHaveLength(2);
                expect(keys).toContain("after:proj_1/lang_1");
                expect(alarm).toBeGreaterThan(Date.now() + 4 * 60_000);
            });
            const recorded = failure === "stores" ? 1 : 0;
            expect(upstream.wait).toBe("true");
            expect(upstream.writes).toBe(1);
            expect(billed()).toHaveLength(recorded);

            upstream.down = false;
            if (failure === "refuses") {
                upstream.tinybird = undefined;
                await runAlarm(id);
                expect(upstream.writes).toBe(2);
                expect(upstream.lookups).toBe(0);
                expect(billed()).toHaveLength(1);
                expect(await stored()).toEqual({ keys: [], alarm: null });
                return;
            }
            // Too early to tell, then no answer: it is not sent again.
            await runAlarm(id);
            expect(upstream.lookups).toBe(0);
            await wait();
            await runAlarm(id);
            expect(upstream.lookups).toBe(1);
            expect((await stored()).keys).toHaveLength(1);
            expect(billed()).toHaveLength(recorded);

            upstream.tinybird = undefined;
            for (const recorded of [0, "0", undefined]) {
                upstream.lookup = () => Response.json({ data: [{ recorded }] });
                await runAlarm(id);
                expect((await stored()).keys).toHaveLength(1);
                expect(upstream.writes).toBe(1);
            }
            upstream.lookup = undefined;
            if (failure !== "stores") {
                const [key] = (await stored()).keys;
                const event = await inStorage(async (storage) => {
                    const saved = await storage.get<{ event: { id: string } }>(
                        key,
                    );
                    await storage.put(key, {
                        ...saved,
                        since: Date.now() - 8 * 86400_000,
                    });
                    return saved?.event;
                });
                // The event stays here until the guard has it.
                vi.spyOn(
                    GenerationCoordinatorV2.prototype,
                    "addDubbingReview",
                ).mockRejectedValueOnce(new Error("Connection lost"));
                await runAlarm(id);
                expect((await stored()).keys).toEqual([key]);
                await runAlarm(id);
                await runAlarm(id);
                expect(await stored()).toEqual({ keys: [], alarm: null });

                const row = `dubbing_review WHERE id = '${event?.id}'`;
                const [{ details }] = await guardSql(`SELECT * FROM ${row}`);
                expect(JSON.parse(String(details))).toMatchObject({
                    id: event?.id,
                    isBilledUsage: true,
                    modelUsed: MODEL,
                });
                await reportDubbingReview(env);
                expect(await env.KV.get("dubbing-review", "json")).toEqual({
                    paused: false,
                    events: 1,
                });
                await guardSql(
                    `UPDATE dubbing_review SET resolved = 1 WHERE id = '${event?.id}'`,
                );
                await reportDubbingReview(env);
                expect(await env.KV.get("dubbing-review", "json")).toEqual({
                    paused: false,
                    events: 0,
                });
                expect(upstream.writes).toBe(1);
                return;
            }
            await runAlarm(id);
            expect(upstream.writes).toBe(1);
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(2);
            expect(await stored()).toEqual({ keys: [], alarm: null });
            expect(billed()).toHaveLength(1);
        },
        30_000,
    );

    it("cleans up a purchase whose save never reached the coordinator", async () => {
        const { upstream, billed } = mockElevenLabs();
        const { key } = await createTestApiKey({ user: { packBalance: 100 } });
        vi.spyOn(
            GenerationCoordinatorV2.prototype,
            "updateProviderJob",
        ).mockRejectedValueOnce(new Error("Save never arrived"));
        const { response } = await send(dubRequest(key));
        expect(response.status).toBe(503);
        expect(billed()).toEqual([]);
        expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
        const reference = upstream.form?.get("reference");
        expect(reference).toBe(
            `pollinations:dubbing:test:${response.headers.get("x-request-id")}`,
        );
        const now = Date.now();
        const project = {
            project_id: "proj_1",
            reference,
            created_at: new Date(now).toISOString(),
        };
        const other = String(reference).replace(":test:", ":production:");
        const forged = `pollinations:dubbing:test:${crypto.randomUUID()}`;
        const earlier = new Date(now - 30 * 60_000).toISOString();
        const unrelated = [
            {
                ...project,
                project_id: "legacy",
                reference: crypto.randomUUID(),
            },
            { ...project, project_id: "other", reference: other },
            { ...project, project_id: "forged", reference: forged },
            { ...project, project_id: "unknown", created_at: "invalid" },
            { ...project, project_id: "copy", created_at: earlier },
            { ...project, project_id: "../another" },
        ];
        const deleted: string[] = [];
        const cursors: (string | null)[] = [];
        vi.mocked(fetch).mockImplementation(async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            if (req.method === "DELETE") {
                deleted.push(url.pathname);
                return new Response(null, {
                    status: deleted.length === 1 ? 503 : 204,
                });
            }
            const cursor = url.searchParams.get("cursor");
            cursors.push(cursor);
            return Response.json(
                cursor
                    ? { projects: deleted.length < 2 ? [project] : [] }
                    : { projects: unrelated, next_cursor: "second+page" },
            );
        });
        const sweep = async (hours: number) => {
            await cleanupDubs(env, now + hours * 3600_000);
            await cleanupDubs(env, now + hours * 3600_000 + 300_000);
        };
        await sweep(24);
        // Only the unreadable date cannot be shown to be under 25 hours.
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: true,
        });
        expect(cursors).toEqual([null, "second+page"]);
        expect(deleted).toEqual([]);
        await sweep(26);
        expect(deleted).toEqual([PROJECT]);
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: true,
        });
        await sweep(27);
        expect(deleted).toEqual([PROJECT, PROJECT]);
        // The malformed and unverified projects still need review.
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: true,
        });
        unrelated.splice(2);
        await sweep(28);
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: false,
        });
    }, 20_000);

    it("keeps a failed deletion visible after its proof expires, without deleting again", async () => {
        const created = Date.now();
        const reference = `pollinations:dubbing:test:${crypto.randomUUID()}`;
        await env.KV.put(reference, String(created));
        const project = {
            project_id: "proj_1",
            reference,
            created_at: new Date(created).toISOString(),
        };
        const deletes: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (req.method === "DELETE") {
                    deletes.push(new URL(req.url).pathname);
                    return new Response(null, { status: 503 });
                }
                return Response.json({ projects: [project] });
            },
        );
        await cleanupDubs(env, created + 29 * 86400_000);
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: true,
        });
        await env.KV.delete(reference);
        await cleanupDubs(env, created + 31 * 86400_000);
        expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
            alert: true,
        });
        expect(deletes).toEqual([PROJECT]);
    });

    it("bounds slow deletions and reaches the rest of the page and the next page", async () => {
        const now = Date.now();
        const created = now - 2 * 86400_000;
        const projects = Array.from({ length: 13 }, (_, i) => ({
            project_id: `proj_${i}`,
            reference: `pollinations:dubbing:test:${crypto.randomUUID()}`,
            created_at: new Date(created).toISOString(),
        }));
        for (const project of projects)
            await env.KV.put(project.reference, String(created));
        let time = now;
        vi.spyOn(Date, "now").mockImplementation(() => time);
        const attempted: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                const url = new URL(req.url);
                if (req.method === "DELETE") {
                    attempted.push(
                        url.pathname.slice(url.pathname.lastIndexOf("/") + 1),
                    );
                    time += 30_000;
                    return new Response(null, { status: 503 });
                }
                return Response.json(
                    url.searchParams.has("cursor")
                        ? { projects: projects.slice(-1) }
                        : {
                              projects: projects.slice(0, -1),
                              next_cursor: "last",
                          },
                );
            },
        );
        for (
            let tick = 0;
            tick < 5 && attempted.length < projects.length;
            tick++
        ) {
            const start = time;
            await cleanupDubs(env, time);
            expect(time - start).toBeLessThanOrEqual(180_000);
            expect(await env.KV.get("dubbing-cleanup", "json")).toMatchObject({
                alert: true,
            });
            time = start + 300_000;
        }
        expect(attempted).toEqual(projects.map((p) => p.project_id));
    });

    it("keeps a failed listing visible until a full scan succeeds", async () => {
        const { upstream } = mockElevenLabs();
        upstream.down = true;
        const scan = async () => {
            await cleanupDubs(env, Date.now());
            return env.KV.get("dubbing-cleanup", "json");
        };
        expect(await scan()).toMatchObject({ alert: true });
        upstream.down = false;
        vi.mocked(fetch).mockResolvedValueOnce(
            Response.json({ projects: [], next_cursor: "next" }),
        );
        expect(await scan()).toMatchObject({ alert: true });
        expect(await scan()).toMatchObject({ alert: false });
    });

    it("finds the project when the answer to its purchase is lost", async () => {
        const { upstream, billed } = mockElevenLabs();
        upstream.create = () => new Response("lost", { status: 502 });
        const { key } = await createTestApiKey({ user: { packBalance: 100 } });
        const { response, body } = await send(dubRequest(key));
        expect(response.status).toBe(200);
        expect(body).toEqual(FLAC);
        expect(upstream.count("POST /v1/dubbing/project")).toBe(1);
        await vi.waitFor(() => expect(billed()).toHaveLength(1));
        await vi.waitFor(() =>
            expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
        );
    }, 30_000);

    it.each([
        ["", false],
        [" behind the origin", true],
    ])(
        "hands a file too large to upload over as a private Media link%s",
        async (_, origin) => {
            if (origin) useOrigin();
            const { upstream, billed } = mockElevenLabs();
            upstream.seconds = 125;
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            // 24 MB of 8-bit samples become 96 MB of 32-bit ones.
            const file = silentWav(125, 192_000);
            const { size } = await cleanAudio(file, 600);
            const { response } = await send(dubRequest(key, { file }));
            expect(response.status).toBe(200);
            expect(upstream.form?.get("file")).toBeNull();
            const id = String(upstream.form?.get("source_url")).match(
                /^https:\/\/media\.pollinations\.ai\/(i_[a-f0-9]{64})$/,
            )?.[1];
            const stored = await env.MEDIA.get(id ?? "", "bytes=0-3");
            expect(stored?.headers.get("content-range")).toBe(
                `bytes 0-3/${size}`,
            );
            expect(stored?.headers.get("content-type")).toBe("audio/wav");
            expect(await stored?.text()).toBe("RIFF");
            await vi.waitFor(() => expect(billed()).toHaveLength(1));
            expect(await balanceOf(userId)).toBeCloseTo(
                100 - PER_SECOND * 125,
                6,
            );

            // A small file is still sent directly, so no link to it exists.
            upstream.seconds = 2;
            await send(dubRequest(key));
            expect(upstream.form?.get("file")).toBeInstanceOf(File);
            expect(upstream.form?.get("source_url")).toBeNull();
            await vi.waitFor(() => {
                expect(billed()).toHaveLength(2);
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(2);
            });
        },
        60_000,
    );

    it("buys nothing when dubbing is paused while a large file is stored", async () => {
        const { upstream, billed } = mockElevenLabs();
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        await guard().addDubbingReview("proj_0/lang_0", "pause", "{}");
        // The first check ran just before the pause.
        vi.spyOn(
            GenerationCoordinatorV2.prototype,
            "dubbingReview",
        ).mockResolvedValueOnce({ paused: false, events: 0 });
        const { response, text } = await send(
            dubRequest(key, { file: silentWav(125, 192_000) }),
        );
        expect(response.status).toBe(503);
        expect(text).toContain("New dubs are temporarily paused.");
        expect(upstream.calls).toEqual([]);
        expect(billed()).toEqual([]);
        expect(await holdsOf(userId)).toEqual([]);
        expect(await balanceOf(userId)).toBe(100);
    }, 60_000);

    it("names the language ElevenLabs refused", async () => {
        const { upstream, billed } = mockElevenLabs();
        upstream.create = () =>
            Response.json(
                { detail: { message: "Invalid language tag 'zz'." } },
                { status: 400 },
            );
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const { response, text } = await send(dubRequest(key));
        expect(response.status).toBe(400);
        expect(JSON.parse(text).error.message).toBe(
            "Invalid language tag 'zz'.",
        );
        expect(upstream.calls).toHaveLength(1);
        expect(billed()).toEqual([]);
        expect(await holdsOf(userId)).toEqual([]);
    });

    it.each([
        ["source_too_short", 400],
        ["source_download_failed", 502],
        ["internal_error", 502],
    ])(
        "charges nothing when the project fails with %s",
        async (code, status) => {
            const { upstream, billed } = mockElevenLabs();
            upstream.error = { code, message: `Failed: ${code}` };
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const { response, text } = await send(dubRequest(key));
            expect(response.status).toBe(status);
            expect(text).toContain(`Failed: ${code}`);
            await vi.waitFor(() =>
                expect(upstream.count(`DELETE ${PROJECT}`)).toBe(1),
            );
            await vi.waitFor(async () =>
                expect(await holdsOf(userId)).toEqual([]),
            );
            expect(billed()).toEqual([]);
            expect(await balanceOf(userId)).toBe(100);
        },
        30_000,
    );
});
