import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callWanAPI } from "../../src/image/models/wanVideoModel.ts";
import { callQwenImageAPI } from "../../src/image/models/qwenImageModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

/**
 * Body-read settlement for the Replicate fleet (issue: paid prediction
 * succeeds, then the artifact download's `arrayBuffer()` read fails —
 * the error must carry the same billedUsage the success path reports;
 * on unpatched main the bare TypeError settles $0).
 *
 * Reuses the wanVideoModel.test.ts mock pattern: Prefer:wait returns a
 * terminal SUCCEEDED prediction inline (the provider has billed), then the
 * artifact GET returns a Response whose arrayBuffer() rejects.
 */

const REPLICATE_PREDICTIONS = /^https:\/\/api\.replicate\.com\/v1\/models\/(.+)\/predictions$/;
const VIDEO_URL = "https://video.example.com/wan-output.mp4";
const IMAGE_URL = "https://image.example.com/qwen-output.jpg";

const baseParams: ImageParams = {
    model: "alibaba/wan-2.7",
    width: 1280,
    height: 720,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: true,
    duration: 5,
};

function succeedPredictionThenFailingBodyRead(
    outputUrl: string,
    outputShape: "string" | "array" = "string",
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (REPLICATE_PREDICTIONS.test(href) || href.includes("/v1/predictions")) {
                void init;
                return new Response(
                    JSON.stringify({
                        id: "pred-body-read-test",
                        status: "succeeded",
                        output:
                            outputShape === "array"
                                ? [outputUrl]
                                : outputUrl,
                        metrics: { video_output_duration_seconds: 5 },
                    }),
                    { status: 200 },
                );
            }
            if (href === outputUrl) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ "Content-Type": "video/mp4" }),
                    arrayBuffer: () =>
                        Promise.reject(new TypeError("terminated")),
                    async json() {
                        throw new Error("no json");
                    },
                    async text() {
                        throw new Error("no text");
                    },
                } as unknown as Response;
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

function setReplicateEnv() {
    syncImageEnv(
        { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
        ["REPLICATE_API_TOKEN"],
    );
}

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("Replicate fleet body-read settlement (paid prediction, failed artifact body read)", () => {
    it("wanVideoModel settles the requested seconds on a mid-download body-read failure", async () => {
        setReplicateEnv();
        succeedPredictionThenFailingBodyRead(VIDEO_URL);
        let error: any;
        try {
            await callWanAPI("a prompt", baseParams);
        } catch (err) {
            error = err;
        }
        expect(error).toBeInstanceOf(Error);
        expect(error?.billedUsage).toEqual({ completionVideoSeconds: 5 });
    });

    it("qwenImageModel settles the flat per-image charge on a failed body read", async () => {
        setReplicateEnv();
        succeedPredictionThenFailingBodyRead(IMAGE_URL, "array");
        let error: any;
        try {
            await callQwenImageAPI("a prompt", {
                ...baseParams,
                model: "qwen/qwen-image-2.1-turbo",
                width: 512,
                height: 512,
            });
        } catch (err) {
            error = err;
        }
        expect(error).toBeInstanceOf(Error);
        expect(error?.billedUsage).toEqual({ completionImageTokens: 1 });
    });
});
