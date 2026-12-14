import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callXaiVideoAPI } from "../../src/image/models/xaiVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

// Issue 339: pollXaiVideo uses raw fetch() with no AbortSignal and no
// redirect: "manual", so one blackholed poll pins the paid request and a 3xx
// from api.x.ai forwards the Bearer key to the redirect target. The fix adds
// a per-request timeout, manual redirects, and a bounded error-body read.

interface RecordedRequest {
    url: string;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
    signal: AbortSignal | undefined;
}

const XAI_SUBMIT = "https://api.x.ai/v1/videos/generations";
const XAI_POLL = "https://api.x.ai/v1/videos/req-123";
const VIDEO_URL = "https://video.x.ai/output.mp4";

const baseParams: ImageParams = {
    model: "x-ai/grok-imagine-video-1.5-lite",
    width: 1280,
    height: 720,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    duration: 5,
};

function recordRequest(requests: RecordedRequest[], init?: RequestInit) {
    requests.push({
        url: XAI_POLL,
        authorization: new Headers(init?.headers).get("Authorization"),
        redirect: init?.redirect,
        signal: init?.signal ?? undefined,
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("callXaiVideoAPI poll hardening", () => {
    it("poll fetches carry signal + redirect manual + Bearer", async () => {
        syncImageEnv(
            { XAI_API_KEY: "xai-key-secret-test" } as CloudflareBindings,
            ["XAI_API_KEY"],
        );
        const requests: RecordedRequest[] = [];
        let polls = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
                const href =
                    typeof input === "string" ? input : input.toString();
                if (href === XAI_SUBMIT) {
                    return Response.json({ request_id: "req-123" });
                }
                if (href === XAI_POLL) {
                    recordRequest(requests, init);
                    polls += 1;
                    return Response.json(
                        polls > 1
                            ? {
                                  status: "done",
                                  video: {
                                      url: VIDEO_URL,
                                      duration: 5,
                                  },
                                  usage: { cost_in_usd_ticks: 0 },
                              }
                            : { status: "pending" },
                    );
                }
                if (href === VIDEO_URL) {
                    return new Response(new Uint8Array([0, 0, 0, 24]), {
                        status: 200,
                        headers: {
                            "Content-Type": "video/mp4",
                            "Content-Length": "4",
                        },
                    });
                }
                return new Response("not found", { status: 404 });
            },
        );

        const result = await callXaiVideoAPI(
            "a cat surfing",
            baseParams,
            "grok-video-1.5",
        );
        expect(result.buffer.length).toBeGreaterThan(0);

        expect(requests.length).toBeGreaterThanOrEqual(2);
        for (const r of requests) {
            expect(r.authorization).toBe("Bearer xai-key-secret-test");
            expect(r.redirect).toBe("manual");
            expect(r.signal).toBeInstanceOf(AbortSignal);
        }
    });

    it("bounds the error body read at 64 KiB and cancels the stream", async () => {
        syncImageEnv(
            { XAI_API_KEY: "xai-key-secret-test" } as CloudflareBindings,
            ["XAI_API_KEY"],
        );
        let cancelled = false;
        // An infinite stream of 'x' — the reader must stop at the cap.
        const infinite = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
            },
            cancel() {
                cancelled = true;
            },
        });
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
                const href =
                    typeof input === "string" ? input : input.toString();
                if (href === XAI_SUBMIT) {
                    return Response.json({ request_id: "req-123" });
                }
                // 400 → the error branch must read bounded, then throw 400.
                return new Response(infinite, {
                    status: 400,
                    headers: { "Content-Type": "text/plain" },
                });
            },
        );

        await expect(
            callXaiVideoAPI("a cat surfing", baseParams, "grok-video-1.5"),
        ).rejects.toThrow(/xAI video poll failed/);
        expect(cancelled).toBe(true);
    });
});
