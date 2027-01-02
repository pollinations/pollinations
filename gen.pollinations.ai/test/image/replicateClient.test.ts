import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncImageEnvironment } from "../../src/image/handler.ts";
import {
    ReplicateError,
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../../src/image/utils/replicateClient.ts";

beforeEach(() => {
    syncImageEnvironment({
        ...env,
        REPLICATE_API_TOKEN: "r8_test_token",
    } as CloudflareBindings);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

const PINNED_PREDICTION_URL = "https://api.replicate.com/v1/predictions";
const MODEL = "bytedance/seedance-2.0";
const OFFICIAL_PREDICTION_URL = `https://api.replicate.com/v1/models/${MODEL}/predictions`;

describe("runReplicatePrediction", () => {
    it("retains the full provider body through the public error adapter", async () => {
        const body = JSON.stringify({
            detail: "x".repeat(20000),
            token: "test-only",
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(body, { status: 429 }),
        );
        const error = await runReplicatePrediction({
            model: MODEL,
            input: {},
        }).catch((error) =>
            toReplicateUpstreamError(error, "generation failed"),
        );
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 429,
            responseBody: body,
        });
        expect(error).toHaveProperty("message", expect.stringContaining(body));
    });

    it("returns when initial response is succeeded", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_123",
                    status: "succeeded",
                    output: "https://replicate.delivery/x/video.mp4",
                    metrics: {
                        predict_time: 12.5,
                        video_output_duration_seconds: 8,
                    },
                }),
                { status: 201 },
            ),
        );

        const result = await runReplicatePrediction<{ prompt: string }, string>(
            {
                model: MODEL,
                input: { prompt: "test" },
            },
        );

        expect(result.output).toBe("https://replicate.delivery/x/video.mp4");
        expect(result.predictTimeSeconds).toBe(12.5);
        expect(result.videoOutputDurationSeconds).toBe(8);
        expect(result.id).toBe("pred_123");

        const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(OFFICIAL_PREDICTION_URL);
        expect(init.method).toBe("POST");
        const headers = new Headers(init.headers);
        expect(headers.get("Authorization")).toBe("Bearer r8_test_token");
        expect(headers.get("Prefer")).toBe("wait=60");
        expect(headers.get("Cancel-After")).toBe("60m");
        const body = JSON.parse(init.body as string);
        expect(body.input).toEqual({ prompt: "test" });
        expect(body.version).toBeUndefined();
    });

    it("uses /v1/predictions with version in body when version is pinned", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_pinned",
                    status: "succeeded",
                    output: "https://replicate.delivery/v/pinned.mp4",
                    metrics: { predict_time: 8 },
                }),
                { status: 201 },
            ),
        );

        await runReplicatePrediction<{ prompt: string }, string>({
            model: MODEL,
            version: "abc123def456",
            input: { prompt: "test" },
        });

        const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(PINNED_PREDICTION_URL);
        const body = JSON.parse(init.body as string);
        expect(body.version).toBe("abc123def456");
        expect(body.input).toEqual({ prompt: "test" });
    });

    it("backs off a throttled poll without creating a second prediction", async () => {
        vi.useFakeTimers();
        const prediction = { id: "pred_throttled", status: "processing" };
        const calls = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(prediction))
            .mockResolvedValueOnce(
                Response.json(
                    {},
                    { status: 429, headers: { "retry-after": "12" } },
                ),
            )
            .mockResolvedValueOnce(
                Response.json({
                    ...prediction,
                    status: "succeeded",
                    output: "image",
                }),
            );
        const result = runReplicatePrediction({ model: MODEL, input: {} });
        await vi.advanceTimersByTimeAsync(5000 + 11999);
        expect(calls).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toMatchObject({
            id: prediction.id,
            output: "image",
        });
        const poll = "https://api.replicate.com/v1/predictions/pred_throttled";
        expect(
            calls.mock.calls.map(([url, init]) => [url, init?.method]),
        ).toEqual([
            [OFFICIAL_PREDICTION_URL, "POST"],
            [poll, "GET"],
            [poll, "GET"],
        ]);
    });

    it("uses one deadline for Cancel-After and local polling", async () => {
        vi.useFakeTimers();
        const cancelUrl =
            "https://api.replicate.com/v1/predictions/pred_wan_27/cancel";
        let cancelCalls = 0;
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url) => {
                if (url === cancelUrl) {
                    cancelCalls++;
                    return new Response(
                        JSON.stringify({
                            id: "pred_wan_27",
                            status: "canceled",
                        }),
                        { status: 200 },
                    );
                }
                return new Response(
                    JSON.stringify({
                        id: "pred_wan_27",
                        status: "processing",
                        urls: {
                            get: "https://api.replicate.com/v1/predictions/pred_wan_27",
                            cancel: cancelUrl,
                        },
                    }),
                    { status: 201 },
                );
            });

        const promise = runReplicatePrediction({
            model: "wan-video/wan-2.7-t2v",
            input: { prompt: "test" },
        });
        const assertion = expect(promise).rejects.toMatchObject({
            name: "ReplicateError",
            status: 504,
        });

        const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
        expect(new Headers(init.headers).get("Cancel-After")).toBe("60m");
        await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
        expect(cancelCalls).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        await assertion;
        expect(cancelCalls).toBe(1);
    });

    it("does not issue a poll once the wait consumes the remaining deadline", async () => {
        vi.useFakeTimers();
        const cancelUrl =
            "https://api.replicate.com/v1/predictions/pred_deadline/cancel";
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (_url, init) => {
                if (init?.method === "GET") {
                    return Response.json({
                        id: "pred_deadline",
                        status: "succeeded",
                        output: "https://replicate.delivery/late.mp4",
                    });
                }
                return Response.json({
                    id: "pred_deadline",
                    status: "processing",
                });
            });
        const result = runReplicatePrediction({
            model: MODEL,
            input: {},
        });
        // The create response arrives with only three seconds left.
        vi.setSystemTime(Date.now() + 60 * 60_000 - 3000);
        const settled = result.then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        await vi.advanceTimersByTimeAsync(3000);
        expect(await settled).toMatchObject({
            error: { name: "ReplicateError", status: 504 },
        });
        expect(
            fetchSpy.mock.calls.some(([, init]) => init?.method === "GET"),
        ).toBe(false);
        expect(fetchSpy.mock.calls.at(-1)?.[0]).toBe(cancelUrl);
    });

    it.each([999, 1000, 1001])(
        "keeps success from a poll started before the deadline (%i ms)",
        async (delay) => {
            vi.useFakeTimers();
            const output = "https://replicate.delivery/test/video.mp4";
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValueOnce(
                    Response.json({
                        id: "pred_inflight",
                        status: "processing",
                    }),
                )
                .mockImplementationOnce(
                    () =>
                        new Promise<Response>((resolve) => {
                            setTimeout(
                                () =>
                                    resolve(
                                        Response.json({
                                            id: "pred_inflight",
                                            status: "succeeded",
                                            output,
                                        }),
                                    ),
                                delay,
                            );
                        }),
                );
            const result = runReplicatePrediction({
                model: MODEL,
                input: {},
            });
            vi.setSystemTime(Date.now() + 60 * 60_000 - 6000);
            const assertion = expect(result).resolves.toMatchObject({
                id: "pred_inflight",
                output,
            });
            await vi.advanceTimersByTimeAsync(5000);
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("GET");
            await vi.advanceTimersByTimeAsync(delay);
            await assertion;
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        },
    );

    it("throws ReplicateError on prediction status: failed", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_fail",
                    status: "failed",
                    error: "model returned NSFW content",
                }),
                { status: 201 },
            ),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toThrowError(ReplicateError);
    });

    it.each([
        [
            "invalid Seedance input (E006)",
            "ModelError: The input was invalid. (E006)",
        ],
        [
            "content filter rejection (E005)",
            "ModelError: The input or output was flagged as sensitive. Please try again with different inputs. (E005)",
        ],
        [
            "input validation error (e.g. expired image URL)",
            "Input validation error: timed out downloading https://example.com/img.jpg",
        ],
        [
            "malformed image input",
            "cannot identify image file '/tmp/tmpuv5xc__efile.jpg'",
        ],
        [
            "lip sync source without a face",
            "Async prediction failed: ValueError: no face found in the video",
        ],
    ])("classifies %s as 400 (user input error)", async (_, errorMessage) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_user_err",
                    status: "failed",
                    error: errorMessage,
                }),
                { status: 201 },
            ),
        );

        await expect(
            runReplicatePrediction({
                model: MODEL,
                input: { prompt: "x" },
            }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 400,
        });
    });

    it.each([
        "ModelError: Service is currently unavailable due to high demand. Please try again later. (E003)",
        "ModelError: Service is temporarily unavailable. (E004)",
    ])("classifies provider capacity errors as 503: %s", async (message) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_capacity",
                    status: "failed",
                    error: message,
                }),
                { status: 201 },
            ),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 503,
        });
    });

    it.each(["aborted", "canceled"] as const)(
        "classifies deadline terminal status %s as 504",
        async (status) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(
                    JSON.stringify({
                        id: `pred_${status}`,
                        status,
                        error: `Prediction ${status}`,
                    }),
                    { status: 201 },
                ),
            );

            await expect(
                runReplicatePrediction({
                    model: MODEL,
                    input: { prompt: "x" },
                }),
            ).rejects.toMatchObject({
                name: "ReplicateError",
                status: 504,
            });
        },
    );

    it("classifies deadline failure messages as 504", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_deadline",
                    status: "failed",
                    error: "Prediction exceeded its deadline",
                }),
                { status: 201 },
            ),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 504,
        });
    });

    it("times out with 504 when prediction stays processing past poll budget", async () => {
        vi.useFakeTimers();
        const cancelUrl =
            "https://api.replicate.com/v1/predictions/pred_stuck/cancel-custom";
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url) => {
                if (url === cancelUrl) {
                    return new Response(
                        JSON.stringify({
                            id: "pred_stuck",
                            status: "canceled",
                        }),
                        { status: 200 },
                    );
                }
                return new Response(
                    JSON.stringify({
                        id: "pred_stuck",
                        status: "processing",
                        urls: {
                            get: "https://api.replicate.com/v1/predictions/pred_stuck",
                            cancel: cancelUrl,
                        },
                    }),
                    { status: 201 },
                );
            });

        const promise = runReplicatePrediction({
            model: MODEL,
            input: { prompt: "x" },
        });
        // Attach rejection handler before advancing timers so the rejection
        // is observed (avoids Vitest "unhandled rejection" complaint).
        const assertion = expect(promise).rejects.toMatchObject({
            name: "ReplicateError",
            status: 504,
        });
        await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
        await assertion;

        const [requestUrl, init] = fetchSpy.mock.calls.at(-1) as [
            string,
            RequestInit,
        ];
        expect(requestUrl).toBe(cancelUrl);
        expect(init.method).toBe("POST");
        expect(
            fetchSpy.mock.calls.some(
                ([url, pollInit]) =>
                    url !== cancelUrl && pollInit?.method === "GET",
            ),
        ).toBe(true);
        expect(new Headers(init.headers).get("Authorization")).toBe(
            "Bearer r8_test_token",
        );
        vi.useRealTimers();
    });

    it("preserves the 504 when fallback cancellation fails", async () => {
        vi.useFakeTimers();
        const cancelUrl =
            "https://api.replicate.com/v1/predictions/pred_stuck/cancel";
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url) => {
                if (url === cancelUrl) {
                    return new Response("upstream cancellation failure", {
                        status: 500,
                    });
                }
                return new Response(
                    JSON.stringify({
                        id: "pred_stuck",
                        status: "processing",
                        urls: {
                            get: "https://api.replicate.com/v1/predictions/pred_stuck",
                        },
                    }),
                    { status: 201 },
                );
            });

        const promise = runReplicatePrediction({
            model: MODEL,
            input: { prompt: "x" },
        });
        // Attach rejection handler before advancing timers so the rejection
        // is observed (avoids Vitest "unhandled rejection" complaint).
        const assertion = expect(promise).rejects.toMatchObject({
            name: "ReplicateError",
            status: 504,
        });
        await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000);
        await assertion;

        const [requestUrl, init] = fetchSpy.mock.calls.at(-1) as [
            string,
            RequestInit,
        ];
        expect(requestUrl).toBe(cancelUrl);
        expect(init.method).toBe("POST");
        vi.useRealTimers();
    });

    it("preserves the 504 when cancellation never settles", async () => {
        vi.useFakeTimers();
        const cancelUrl =
            "https://api.replicate.com/v1/predictions/pred_stuck/cancel";
        const cancelSignals: AbortSignal[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (url === cancelUrl) {
                cancelSignals.push(init?.signal as AbortSignal);
                return new Promise<Response>(() => {});
            }
            return new Response(
                JSON.stringify({
                    id: "pred_stuck",
                    status: "processing",
                    urls: {
                        get: "https://api.replicate.com/v1/predictions/pred_stuck",
                    },
                }),
                { status: 201 },
            );
        });

        const promise = runReplicatePrediction({
            model: MODEL,
            input: { prompt: "x" },
        });
        const assertion = expect(promise).rejects.toMatchObject({
            name: "ReplicateError",
            status: 504,
        });
        await vi.advanceTimersByTimeAsync(60 * 60_000 + 5_001);
        await assertion;

        expect(cancelSignals).toHaveLength(1);
        expect(cancelSignals[0].aborted).toBe(true);
    });

    it("classifies generic prediction failures as 500 (upstream error)", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    id: "pred_upstream_err",
                    status: "failed",
                    error: "CUDA out of memory",
                }),
                { status: 201 },
            ),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 500,
        });
    });

    it("polls /predictions/{id} when initial response is processing", async () => {
        vi.useFakeTimers();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    id: "pred_poll",
                    status: "processing",
                    urls: {
                        get: "https://api.replicate.com/v1/predictions/pred_poll",
                    },
                }),
                { status: 201 },
            ),
        );
        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ id: "pred_poll", status: "processing" }),
                { status: 200 },
            ),
        );
        fetchSpy.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    id: "pred_poll",
                    status: "succeeded",
                    output: "https://replicate.delivery/y/done.mp4",
                    metrics: { predict_time: 30 },
                }),
                { status: 200 },
            ),
        );

        const promise = runReplicatePrediction<{ prompt: string }, string>({
            model: MODEL,
            input: { prompt: "test" },
        });
        await vi.advanceTimersByTimeAsync(20_000);
        const result = await promise;

        expect(result.output).toBe("https://replicate.delivery/y/done.mp4");
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        const [pollUrl] = fetchSpy.mock.calls[1] as [string];
        expect(pollUrl).toBe(
            "https://api.replicate.com/v1/predictions/pred_poll",
        );
        vi.useRealTimers();
    });

    it("wraps network-level fetch failures with the endpoint URL", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValue(
            new TypeError("Network connection lost"),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 502,
            url: OFFICIAL_PREDICTION_URL,
            message: `Replicate POST ${OFFICIAL_PREDICTION_URL} network failure: Network connection lost`,
        });
    });

    it("maps Replicate auth/infra HTTP errors to 502", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(JSON.stringify({ detail: "Invalid token" }), {
                status: 401,
            }),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 502,
        });
    });

    it("passes through Replicate 422 input validation errors", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({ detail: "Invalid aspect_ratio: 9:21" }),
                { status: 422 },
            ),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 422,
        });
    });

    it.each([
        ["12", "Request was throttled", "12"],
        [
            "Thu, 31 Dec 2026 23:59:59 GMT",
            "Request was throttled",
            "Thu, 31 Dec 2026 23:59:59 GMT",
        ],
        [null, "Request was throttled. Your rate limit resets in ~30s.", "30"],
    ])(
        "keeps the backoff delay for a temporary Replicate throttle (%s)",
        async (header, detail, expected) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json(
                    { detail },
                    {
                        status: 429,
                        headers: header ? { "Retry-After": header } : {},
                    },
                ),
            );
            const error = await runReplicatePrediction({
                model: MODEL,
                input: {},
            }).catch((error) =>
                toReplicateUpstreamError(error, "generation failed"),
            );
            expect(error).toMatchObject({
                status: 503,
                errorCode: "provider_rate_limit",
                upstreamStatus: 429,
                upstreamHeaders: { "retry-after": expected },
            });
        },
    );

    it.each(["-1", "1.5", "invalid"])(
        "ignores malformed retry hints (%s)",
        async (value) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json(
                    { detail: "Quota exhausted" },
                    { status: 429, headers: { "Retry-After": value } },
                ),
            );
            const error = await runReplicatePrediction({
                model: MODEL,
                input: {},
            }).catch((error) =>
                toReplicateUpstreamError(error, "generation failed"),
            );
            expect(error).toMatchObject({ status: 502, upstreamStatus: 429 });
        },
    );

    it("passes through Replicate 429 rate-limit errors", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(JSON.stringify({ detail: "Rate limited" }), {
                status: 429,
            }),
        );

        await expect(
            runReplicatePrediction({ model: MODEL, input: { prompt: "x" } }),
        ).rejects.toMatchObject({
            name: "ReplicateError",
            status: 429,
        });
    });
});

describe("toReplicateUpstreamError", () => {
    it("preserves classified status, URL, and adapter context", () => {
        expect(
            toReplicateUpstreamError(
                new ReplicateError(
                    "rate limited",
                    429,
                    "https://api.replicate.com/v1/predictions/123",
                ),
                "Wan generation failed",
            ),
        ).toMatchObject({
            name: "UpstreamError",
            message: "Wan generation failed: rate limited",
            status: 502,
            upstreamStatus: 429,
            requestUrl: new URL("https://api.replicate.com/v1/predictions/123"),
        });
    });

    it("explains Seedance's minimum reference video size", () => {
        const providerMessage =
            'Prediction failed: Async prediction failed: ModelError: The input was invalid. Please try again with different inputs. (E006) (uIJ6l3ruRD): Failed to generate video: {"error":{"code":"InvalidParameter","message":"The parameter `content[1]` specified in the request is not valid: the parameter video pixel count specified in the request must be greater than or equal to 407696 for model dreamina-seedance-2-5 in r2v."}}';
        expect(
            toReplicateUpstreamError(
                new ReplicateError(providerMessage, 400),
                "Seedance 2.5 generation failed",
            ),
        ).toMatchObject({
            message:
                "Seedance 2.5 generation failed: Reference video is too small: each frame needs at least 407696 pixels (854x480 or larger). Upscale the clip and try again.",
            upstreamStatus: 400,
        });
    });

    it("does not mask non-Replicate failures", () => {
        const error = new TypeError("coding bug");
        expect(toReplicateUpstreamError(error, "ignored")).toBe(error);
    });
});
