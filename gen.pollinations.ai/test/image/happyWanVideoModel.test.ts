import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callHappyWanAPI } from "../../src/image/models/happyWanVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const REPLICATE_PREDICTIONS =
    /^https:\/\/api\.replicate\.com\/v1\/models\/(.+)\/predictions$/;
const VIDEO_URL = "https://video.example.com/happywan-output.mp4";
const INPUT_IMAGE_URL = "https://img.example.com/first-frame.png";
const LAST_IMAGE_URL = "https://img.example.com/last-frame.png";
// PNG magic bytes so the frame download resolves to image/png.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

interface ReplicateCall {
    model: string;
    input: Record<string, unknown>;
    cancelAfter: string | null;
}

const baseParams: ImageParams = {
    model: "alibaba/happywan",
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

function mockReplicateFetch(calls: ReplicateCall[]) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            const m = href.match(REPLICATE_PREDICTIONS);
            if (m) {
                const body = JSON.parse(init?.body as string) as {
                    input: Record<string, unknown>;
                };
                calls.push({
                    model: m[1],
                    input: body.input,
                    cancelAfter: new Headers(init?.headers).get("Cancel-After"),
                });
                return new Response(
                    JSON.stringify({
                        id: "pred-happywan-test",
                        status: "succeeded",
                        output: body.input.first_frame_image
                            ? [VIDEO_URL]
                            : VIDEO_URL,
                        metrics: {
                            video_output_duration_seconds: 5,
                            resolution_target: body.input.resolution,
                        },
                    }),
                    { status: 200 },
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
            if (href === INPUT_IMAGE_URL || href === LAST_IMAGE_URL) {
                return new Response(PNG_BYTES, {
                    status: 200,
                    headers: { "Content-Type": "image/png" },
                });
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
    vi.restoreAllMocks();
});

describe("happyWanVideoModel", () => {
    it("sends text-to-video to the standard model at 480p by default", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        const result = await callHappyWanAPI(
            "a calm ocean at sunrise",
            baseParams,
            "standard",
        );

        expect(calls).toHaveLength(1);
        expect(calls[0].model).toBe("alibaba/happywan");
        expect(calls[0].input).toMatchObject({
            prompt: "a calm ocean at sunrise",
            duration: 5,
            resolution: "480p",
            generate_audio: true,
            aspect_ratio: "16:9",
        });
        expect(calls[0].input).not.toHaveProperty("first_frame_image");
        expect(calls[0].input).not.toHaveProperty("seed");
        expect(calls[0].cancelAfter).toBe("15m");
        expect(result.mimeType).toBe("video/mp4");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/happywan",
            usage: { completionVideoSeconds: 5 },
            pricingInput: { resolution: "480p" },
        });
    });

    it("routes the prime variant to the prime model at the requested resolution", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        await callHappyWanAPI(
            "a calm ocean at sunrise",
            {
                ...baseParams,
                model: "alibaba/happywan-prime",
                resolution: "1080p",
            },
            "prime",
        );

        expect(calls[0].model).toBe("alibaba/happywan-prime");
        expect(calls[0].input.resolution).toBe("1080p");
    });

    it("sends start and end frames as data URIs and rejects them with references", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        await callHappyWanAPI(
            "a door opening",
            {
                ...baseParams,
                image: [INPUT_IMAGE_URL, LAST_IMAGE_URL],
            },
            "standard",
        );

        expect(calls[0].input.first_frame_image).toMatch(
            /^data:image\/png;base64,/,
        );
        expect(calls[0].input.last_frame_image).toMatch(
            /^data:image\/png;base64,/,
        );

        await expect(
            callHappyWanAPI(
                "a door opening",
                {
                    ...baseParams,
                    image: [INPUT_IMAGE_URL],
                    reference_images: [
                        "https://media.pollinations.ai/style.png",
                    ],
                },
                "standard",
            ),
        ).rejects.toThrow(/cannot be combined/);
    });
});
