import { UpstreamError } from "@shared/error.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callElevenLabsLipsyncAPI } from "../../src/image/models/elevenLabsLipsyncModel.ts";
import type { ImageParams } from "../../src/image/params.ts";
import { providerJob } from "../../src/image/utils/providerJob.ts";
import { prunaSource } from "./fixtures/pruna-source-videos.ts";

const VIDEO = "https://example.com/in.mp4";
const AUDIO = "https://example.com/in.mp3";
const OUTPUT = "https://storage.example.com/out.mp4";
const JOBS = "https://api.elevenlabs.io/v1/lipsync";

const params = (extra: Partial<ImageParams> = {}) =>
    ({
        model: "elevenlabs/eleven-lipsync-v1",
        image: [],
        reference_videos: [VIDEO],
        reference_audios: [AUDIO],
        ...extra,
    }) as ImageParams;

/** The 16x16 fixture, optionally relabelled with another frame size. */
function clip(width = 16, height = 16) {
    const bytes = Uint8Array.from(atob(prunaSource), (c) => c.charCodeAt(0));
    const text = new TextDecoder("latin1").decode(bytes);
    const entry = text.indexOf("avc1", text.indexOf("stsd"));
    const view = new DataView(bytes.buffer);
    view.setUint16(entry + 28, width);
    view.setUint16(entry + 30, height);
    return bytes;
}

type Reply = Record<string, unknown> | Response;

function mockProvider(
    polls: Reply[],
    source = clip(),
    output = () => new Response(new Uint8Array([1, 2, 3])),
    busy = 0,
) {
    const submitted: FormData[] = [];
    const deleted: string[] = [];
    const polled: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === VIDEO) {
            return new Response(source, {
                headers: { "content-length": String(source.length) },
            });
        }
        if (url === OUTPUT) {
            return output();
        }
        expect(new Headers(init?.headers).get("xi-api-key")).toBe("el-test");
        if (init?.method === "POST") {
            expect(url).toBe(JOBS);
            if (busy-- > 0) return new Response("busy", { status: 429 });
            submitted.push(init.body as FormData);
            return Response.json({ lipsync_id: "job-1" }, { status: 202 });
        }
        if (init?.method === "DELETE") {
            deleted.push(url);
            return new Response(null, { status: 204 });
        }
        polled.push(url);
        const reply = polls.shift() ?? { status: "processing" };
        return reply instanceof Response ? reply : Response.json(reply);
    });
    return { submitted, polled, deleted };
}

const completed = {
    status: "completed",
    duration_s: 5.041667,
    outputs: { synced_video: OUTPUT },
};

/** Runs the call to its end while skipping the waits between polls. */
async function settle<T>(run: Promise<T>): Promise<T | UpstreamError> {
    let done = false;
    const result = run
        .catch((error: unknown) => {
            if (error instanceof UpstreamError) return error;
            throw error;
        })
        .finally(() => {
            done = true;
        });
    while (!done) await vi.advanceTimersByTimeAsync(1_000);
    return result;
}

describe("Eleven Lipsync", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        syncImageEnv({ ELEVENLABS_API_KEY: "el-test" } as CloudflareBindings, [
            "ELEVENLABS_API_KEY",
        ]);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("waits out the queue and a failed status check, then bills the reported seconds", async () => {
        const { submitted, polled } = mockProvider([
            { status: "queued" },
            new Response("busy", { status: 503 }),
            completed,
        ]);
        const result = await settle(callElevenLabsLipsyncAPI(params()));
        expect(result).toMatchObject({
            mimeType: "video/mp4",
            durationSeconds: 5.041667,
            trackingData: { usage: { completionVideoSeconds: 5.041667 } },
        });
        expect(submitted.map((form) => Object.fromEntries(form))).toEqual([
            {
                model_id: "eleven_lipsync_v1",
                video_url: VIDEO,
                audio_url: AUDIO,
            },
        ]);
        expect(polled).toEqual(Array(3).fill(`${JOBS}/job-1`));
    });

    it("waits for a free slot when ElevenLabs is running its two jobs", async () => {
        const { submitted } = mockProvider([completed], clip(), undefined, 2);
        const result = await settle(callElevenLabsLipsyncAPI(params()));
        expect(result).toMatchObject({ durationSeconds: 5.041667 });
        expect(submitted).toHaveLength(1);
    });

    it("gives up before the coordinator's step ends when no slot frees", async () => {
        const started = Date.now();
        const { submitted } = mockProvider([], clip(), undefined, Infinity);
        const error = await settle(callElevenLabsLipsyncAPI(params()));
        expect(error).toMatchObject({ status: 503, billedUsage: undefined });
        expect(Date.now() - started).toBeLessThan(9 * 60_000);
        expect(submitted).toHaveLength(0);
    });

    it("deletes a queued job that ElevenLabs measures as too long", async () => {
        const { deleted } = mockProvider([
            { status: "preparing", duration_s: null },
            { status: "queued", duration_s: 3600 },
        ]);
        const error = await settle(callElevenLabsLipsyncAPI(params()));
        expect(error).toMatchObject({ status: 400, billedUsage: undefined });
        expect(deleted).toEqual([`${JOBS}/job-1`]);
    });

    it("bills an over-long job that is already processing", async () => {
        const { deleted } = mockProvider([
            { status: "processing", duration_s: 90 },
            { ...completed, duration_s: 90 },
        ]);
        const result = await settle(callElevenLabsLipsyncAPI(params()));
        expect(result).toMatchObject({
            trackingData: { usage: { completionVideoSeconds: 90 } },
        });
        expect(deleted).toEqual([]);
    });

    it("keeps the video's own soundtrack when no audio is sent", async () => {
        const { submitted } = mockProvider([completed]);
        await settle(
            callElevenLabsLipsyncAPI(params({ reference_audios: undefined })),
        );
        expect(submitted[0].has("audio_url")).toBe(false);
    });

    it("saves a new job, and resumes a saved one without submitting again", async () => {
        const { submitted, polled } = mockProvider([completed, completed]);
        const onSubmitted = vi.fn(async () => {});
        const job = { admittedAt: Date.now(), onSubmitted };
        await settle(
            providerJob.run(job, () => callElevenLabsLipsyncAPI(params())),
        );
        expect(onSubmitted).toHaveBeenCalledExactlyOnceWith("job-1");
        await settle(
            providerJob.run({ ...job, id: "job-1" }, () =>
                callElevenLabsLipsyncAPI(params()),
            ),
        );
        expect(submitted).toHaveLength(1);
        expect(polled).toHaveLength(2);
    });

    it.each([
        ["rejected", "no_audio", 400],
        ["failed", "source_download_failed", 400],
        ["failed", "internal_error", 502],
        ["rejected", "quota_exceeded", 502],
    ])("maps a %s job with %s to %i", async (status, code, expected) => {
        mockProvider([{ status, error: { code, message: "Reason." } }]);
        const error = await settle(callElevenLabsLipsyncAPI(params()));
        expect(error).toMatchObject({ status: expected, message: "Reason." });
    });

    it("fails without charging when a completed job reports no duration", async () => {
        mockProvider([{ ...completed, duration_s: null }]);
        const error = await settle(callElevenLabsLipsyncAPI(params()));
        expect(error).toMatchObject({ status: 502, billedUsage: undefined });
    });

    it("charges a generated video whose download fails", async () => {
        mockProvider(
            [completed],
            clip(),
            () => new Response("gone", { status: 404 }),
        );
        const error = await settle(callElevenLabsLipsyncAPI(params()));
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionVideoSeconds: 5.041667 },
        });
    });

    it.each([
        ["landscape 4K", 3840, 2160, true],
        ["1440p", 2560, 1440, true],
        ["1080p", 1920, 1080, false],
        ["portrait 1080p", 1080, 1920, false],
    ])(
        "checks the size of a %s source before submitting",
        async (_, width, height, refused) => {
            const { submitted } = mockProvider(
                [completed],
                clip(width, height),
            );
            const result = await settle(callElevenLabsLipsyncAPI(params()));
            expect(result instanceof UpstreamError).toBe(refused);
            if (refused) expect(result).toMatchObject({ status: 400 });
            expect(submitted).toHaveLength(refused ? 0 : 1);
        },
    );

    it.each([
        { reference_videos: undefined },
        { duration: 5 },
        { fps: 30 },
        { audio: false },
    ])("rejects %j before submitting", async (extra) => {
        const { submitted } = mockProvider([completed]);
        const error = await settle(callElevenLabsLipsyncAPI(params(extra)));
        expect(error).toMatchObject({ status: 400 });
        expect(submitted).toHaveLength(0);
    });
});
