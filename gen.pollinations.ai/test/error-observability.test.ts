import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import {
    firstCommunityImageBytes,
    firstCommunityVideoBytes,
} from "@shared/community-media.ts";
import {
    createErrorResponseSchema,
    ensureUpstreamOk,
    errorCategory,
    getErrorCodesForStatus,
    handleError,
    RESPONSE_ERROR_CODES,
    UpstreamError,
} from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import { balance } from "@/middleware/balance.ts";
import { logger } from "@/middleware/logger.ts";
import { handleChatCompletionLocal } from "@/text/handler.ts";
import earlyErrorsPipe from "../../enter.pollinations.ai/observability/endpoints/infra_watch_early_errors.pipe?raw";
import modelSamplePipe from "../../enter.pollinations.ai/observability/endpoints/infra_watch_model_sample.pipe?raw";
import { isRetryableFallbackError } from "../src/fallback.ts";
import { throwImageError } from "../src/image/handler.ts";
import { throw3dError } from "../src/model3d/handler.ts";
import { throwTextError } from "../src/text/errors.ts";
import { UserImageError } from "../src/userImage.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

function createTestApp() {
    const app = new Hono<Env>();

    app.use("*", requestId());
    app.use("*", logger);
    app.post("/v1/chat/completions", async (c) => {
        await c.req.json();
        c.set("model", {
            requested: "openai",
            resolved: "openai/gpt-5.4-nano",
            definition: getRegistryModelDefinition("openai/gpt-5.4-nano"),
        });
        throw new UpstreamError(502, {
            message:
                "Stream requested for model openai but upstream returned content-type: application/json",
            requestUrl: new URL("https://portkey.test/v1/chat/completions"),
            responseBody: "application/json",
            cause: new Error("unexpected content type"),
        });
    });
    app.onError(handleError);

    return app;
}

function createTextTestApp() {
    const app = new Hono<Env>();
    app.use("*", requestId());
    app.use("*", logger);
    app.post("/v1/chat/completions", async (c) =>
        handleChatCompletionLocal(c, await c.req.json()),
    );
    app.onError(handleError);
    return app;
}

describe("error observability", () => {
    it("keeps the D1 balance failure in telemetry without exposing it to callers", async () => {
        const requests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                requests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const app = new Hono<Env>();
        app.use("*", logger, balance);
        app.get("/", async (c) => {
            // A real D1 bind failure exercises Drizzle's error wrapper too.
            await c.var.balance.getBalance({
                invalid: true,
            } as unknown as string);
            return c.text("unexpected success");
        });
        app.onError(handleError);
        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://gen.test/"),
            {
                ...env,
                ENVIRONMENT: "test",
                LOG_LEVEL: "error",
                LOG_FORMAT: "text",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(503);
        const body = await response.text();
        expect(body).toContain(
            "Unable to verify balance. Please try again shortly.",
        );
        expect(body).not.toContain("D1_TYPE_ERROR");
        expect(body).not.toContain("Failed query");
        expect(requests).toHaveLength(1);
        const event = await requests[0].json();
        expect(event).toMatchObject({ message: "D1_ERROR" });
        expect(event).not.toHaveProperty("stack");
        expect(JSON.stringify(event)).not.toContain("Failed query");
    });

    it.each(["error", "string", "long"])(
        "excludes the %s cause and stack from telemetry",
        async (kind) => {
            const cause =
                kind === "string"
                    ? "original failure"
                    : Object.assign(new Error("original failure"), {
                          retryable: true,
                          unrelated: "must-not-be-serialized",
                      });
            if (cause instanceof Error) {
                cause.cause = cause;
                if (kind === "long") cause.stack += "x".repeat(20_000);
            }
            const requests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    requests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const app = new Hono<Env>();
            app.use("*", logger);
            app.get("/", () => {
                const error = new HTTPException(503, {
                    message: "Temporarily unavailable",
                    cause,
                });
                error.stack = "wrapper stack".repeat(2_000);
                throw error;
            });
            app.onError(handleError);
            const ctx = createExecutionContext();
            const response = await app.fetch(
                new Request("https://gen.test/"),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "error",
                    LOG_FORMAT: "text",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as unknown as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            const body = await response.text();
            expect(response.status).toBe(503);
            expect(body).toContain("Temporarily unavailable");
            expect(body).not.toContain("original failure");
            expect(body).not.toContain("retryable");
            expect(requests).toHaveLength(1);
            const event = await requests[0].json();
            expect(event).toMatchObject({ message: "overloaded" });
            expect(event).not.toHaveProperty("stack");
            expect(JSON.stringify(event)).not.toMatch(
                /original failure|wrapper stack|must-not-be-serialized/,
            );
        },
    );

    it.each([
        ["image", firstCommunityImageBytes],
        ["video", firstCommunityVideoBytes],
    ] as const)(
        "preserves a retryable community %s failure when its error body cannot be read",
        async (kind, readMedia) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.error(
                                new TypeError("invalid compressed data"),
                            );
                        },
                    }),
                    { status: 503 },
                ),
            );
            const error = await readMedia(
                { data: [{ url: "https://assets.test/output" }] },
                "https://provider.test",
            ).catch((error) => error);
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error).toMatchObject({
                status: 502,
                upstreamStatus: 503,
                requestUrl: new URL("https://assets.test/output"),
                message: `Endpoint ${kind} URL responded 503`,
                responseBody: undefined,
            });
            expect(isRetryableFallbackError(error)).toBe(true);
        },
    );

    it.each([
        "ContentModerationError",
        "content_policy_violation",
        "content_safety_violation",
        "The output audio may be related to copyright restrictions",
    ])(
        "classifies provider code/type %s without rewriting its body",
        async (type) => {
            const responseBody = JSON.stringify({
                error: { type, message: "Request rejected" },
            });
            const error = await ensureUpstreamOk(
                new Response(responseBody, { status: 403 }),
                "https://provider.test",
            ).catch((error) => error);
            expect(isRetryableFallbackError(error)).toBe(false);
            try {
                throwImageError(error);
            } catch (caught) {
                expect(caught).toMatchObject({
                    status: 422,
                    errorCode: "content_policy_violation",
                    responseBody,
                });
            }
        },
    );

    it.each([
        ["moderation_blocked", "Request rejected"],
        [null, "Your request was rejected by the safety system."],
    ])(
        "returns a GPT Image 400 refusal (code %s) as a content-policy 422",
        async (code, message) => {
            const error = await ensureUpstreamOk(
                Response.json({ error: { code, message } }, { status: 400 }),
                "https://provider.test",
            ).catch((error) => error);
            let caught: unknown;
            try {
                throwImageError(error);
            } catch (thrown) {
                caught = thrown;
            }
            expect(caught).toMatchObject({
                status: 422,
                errorCode: "content_policy_violation",
                upstreamStatus: 400,
            });
        },
    );

    it.each([
        ["refusal", "Provider returned error", 422],
        ["permission_denied", "Request blocked by the content filter", 502],
    ])(
        "classifies an OpenRouter image 403 typed %s",
        async (errorType, message, status) => {
            const responseBody = JSON.stringify({
                error: {
                    code: 403,
                    message,
                    metadata: { error_type: errorType },
                },
            });
            const error = await ensureUpstreamOk(
                new Response(responseBody, { status: 403 }),
                "https://openrouter.ai/api/v1/chat/completions",
            ).catch((error) => error);
            expect(isRetryableFallbackError(error)).toBe(status >= 500);
            let caught: unknown;
            try {
                throwImageError(error);
            } catch (thrown) {
                caught = thrown;
            }
            expect(caught).toMatchObject({ status, upstreamStatus: 403 });
        },
    );

    it("does not classify echoed prompt words as an image moderation failure", async () => {
        const responseBody = JSON.stringify({
            error: { code: "over_capacity" },
            request: { prompt: "Explain the NSFW label" },
        });
        const error = await ensureUpstreamOk(
            new Response(responseBody, { status: 503 }),
            "https://provider.test",
        ).catch((error) => error);
        expect(isRetryableFallbackError(error)).toBe(true);
        expect(() => throwImageError(error)).toThrow(error);
        expect(error).toMatchObject({ status: 503, responseBody });
    });

    it.each([
        ["image", throwImageError],
        ["3D", throw3dError],
        ["text", throwTextError],
    ] as const)(
        "returns complete provider bodies through the %s boundary",
        async (_name, throwError) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
            const message = `Provider diagnostic ${"x".repeat(20000)} END`;
            const body = JSON.stringify(
                {
                    error: {
                        message,
                        diagnostic: {
                            token: "provider-test-token",
                            extra: [1, 2, 3],
                        },
                    },
                },
                null,
                2,
            );
            const app = new Hono<Env>();
            app.use("*", logger);
            app.get("/", async () => {
                try {
                    await ensureUpstreamOk(
                        new Response(body, { status: 429 }),
                        "https://provider.test/generate",
                    );
                } catch (error) {
                    throwError(error as UpstreamError);
                }
                return new Response("unexpected success");
            });
            app.onError(handleError);
            const ctx = createExecutionContext();
            const response = await app.fetch(
                new Request("https://gen.test/"),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "error",
                    LOG_FORMAT: "text",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as unknown as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(502);
            expect(await response.json()).toMatchObject({
                status: 502,
                error: {
                    message,
                    details: {
                        upstreamStatus: 429,
                        upstreamHost: "provider.test",
                        upstreamBody: body,
                    },
                },
            });
        },
    );

    it.each([
        `plain provider error\n${"x".repeat(20000)}`,
        "<html><body>gateway detail</body></html>",
    ])("preserves non-JSON provider errors", async (body) => {
        await expect(
            ensureUpstreamOk(
                new Response(body, { status: 408 }),
                "https://provider.test/",
            ),
        ).rejects.toMatchObject({
            message: body,
            responseBody: body,
            status: 504,
            upstreamStatus: 408,
        });
    });

    it.each([
        [401, 502],
        [403, 502],
        [408, 504],
        [415, 415],
        [429, 502],
        [503, 503],
        [524, 502],
    ])(
        "maps provider %s to public %s without changing its body",
        (upstreamStatus, status) => {
            const responseBody = '{"detail":"original provider detail"}';
            expect(
                UpstreamError.fromProvider(upstreamStatus, {
                    message: responseBody,
                    responseBody,
                }),
            ).toMatchObject({
                status,
                upstreamStatus,
                responseBody,
                message: responseBody,
            });
        },
    );

    it("preserves raw diagnostics when classifying image validation and moderation", () => {
        for (const [body, expectedStatus, code] of [
            ['{"detail":[{"msg":"width is too small"}]}', 400, undefined],
            [
                '{"error":{"message":"content policy violation","extra":"keep this"}}',
                422,
                "content_policy_violation",
            ],
        ] as const) {
            const error = UpstreamError.fromProvider(422, {
                message: "provider rejection",
                responseBody: body,
                billedUsage: { completionVideoSeconds: 5 },
            });
            try {
                throwImageError(error);
            } catch (caught) {
                expect(caught).toMatchObject({
                    status: expectedStatus,
                    upstreamStatus: 422,
                    responseBody: body,
                    message: "provider rejection",
                    errorCode: code,
                    billedUsage: { completionVideoSeconds: 5 },
                });
            }
        }
    });

    it("keeps user-image failures at 400 with their original image-host status", () => {
        const error = new UserImageError(
            "Image URL is unavailable",
            "failed_to_download_image",
            new URL("https://images.test/"),
            429,
        );
        for (const throwError of [
            throwImageError,
            throw3dError,
            throwTextError,
        ]) {
            expect(() => throwError(error)).toThrow(error);
        }
        expect(error).toMatchObject({
            status: 400,
            upstreamStatus: 429,
            errorCode: "failed_to_download_image",
        });
    });

    it.each([
        ["image", throwImageError],
        ["3D", throw3dError],
        ["text", throwTextError],
    ] as const)(
        "preserves a caller's payment refusal through the %s boundary",
        async (_name, throwError) => {
            const app = new Hono<Env>();
            app.use("*", logger);
            app.get("/", () =>
                throwError(
                    new PaymentRequiredError(
                        "QUEST_POLLEN_ONLY",
                        "Allow paid credit for the selected alternative.",
                        "https://enter.test/edit-key?id=caller",
                        true,
                    ),
                ),
            );
            app.onError(handleError);
            const response = await app.fetch(
                new Request("https://gen.test/"),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "error",
                    LOG_FORMAT: "text",
                } as unknown as CloudflareBindings,
                createExecutionContext(),
            );
            expect(response.status).toBe(402);
            expect(await response.json()).toMatchObject({
                error: {
                    code: "QUEST_POLLEN_ONLY",
                    message: "Allow paid credit for the selected alternative.",
                    fixUrl: "https://enter.test/edit-key?id=caller",
                },
            });
        },
    );

    it.each(["KEY_BUDGET_EXHAUSTED", "INSUFFICIENT_BALANCE"] as const)(
        "preserves the payment reason %s and its fix link in the 402 envelope",
        async (code) => {
            const app = new Hono<Env>();
            app.use("*", logger);
            app.get("/", () => {
                throw new PaymentRequiredError(
                    code,
                    "Actionable payment guidance",
                    "https://enter.test/top-up",
                );
            });
            app.onError(handleError);
            const response = await app.fetch(
                new Request("https://gen.test/"),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "error",
                    LOG_FORMAT: "text",
                } as unknown as CloudflareBindings,
                createExecutionContext(),
            );
            expect(response.status).toBe(402);
            expect(await response.json()).toMatchObject({
                status: 402,
                error: {
                    code,
                    message: "Actionable payment guidance",
                    fixUrl: "https://enter.test/top-up",
                },
            });
            expect(getErrorCodesForStatus(402)).toContain(code);
        },
    );

    it.each([
        [400, "content_policy_violation"],
        [400, "output_token_limit_exceeded"],
        [400, "unsupported_parameter"],
        [402, "QUEST_POLLEN_RESTRICTED"],
        [429, "community_model_rate_limit"],
    ] as const)("publishes the %s %s error code", (status, code) => {
        const body = {
            status,
            success: false,
            error: { code, message: "documented", timestamp: "2026-11-02" },
        };
        expect(createErrorResponseSchema(status).safeParse(body).success).toBe(
            true,
        );
    });

    it("emits structured Tinybird error events for actionable upstream failures", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const ctx = createExecutionContext();
        const response = await createTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai",
                    stream: true,
                    messages: [
                        {
                            role: "user",
                            content: [
                                { type: "text", text: "test" },
                                {
                                    type: "image_url",
                                    image_url: {
                                        url: "https://example.com/a.png",
                                    },
                                },
                                {
                                    type: "input_audio",
                                    input_audio: {
                                        data: "abc",
                                        format: "mp3",
                                    },
                                },
                            ],
                        },
                        { role: "assistant", content: "hello" },
                    ],
                    tools: [
                        {
                            type: "function",
                            function: { name: "lookup" },
                        },
                    ],
                    tool_choice: "auto",
                    response_format: { type: "json_object" },
                    max_tokens: 256,
                    temperature: 0.7,
                }),
            }),
            {
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(502);
        const body = (await response.json()) as {
            error: Record<string, unknown>;
        };
        expect(body).toMatchObject({
            success: false,
            error: {
                details: {
                    name: "UpstreamError",
                    upstreamHost: "portkey.test",
                    upstreamBody: "application/json",
                },
            },
        });
        expect(body.error).not.toHaveProperty("cause");

        expect(tinybirdRequests).toHaveLength(1);
        expect(tinybirdRequests[0].url).toBe(
            "https://tinybird.test/v0/events?name=error_event",
        );
        expect(tinybirdRequests[0].headers.get("authorization")).toBe(
            "Bearer test_tinybird_token",
        );
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            severity: "error",
            environment: "test",
            route_path: "/v1/chat/completions",
            method: "POST",
            status: 502,
            error_code: "BAD_GATEWAY",
            error_class: "UpstreamError",
            message: "upstream_error",
            upstream_host: "portkey.test",
            model_requested: "openai",
            resolved_model_requested: "openai/gpt-5.4-nano",
        });
        expect(tinybirdPayload).not.toHaveProperty("request_inputs");
        expect(tinybirdPayload).not.toHaveProperty("upstream_body");
        expect(JSON.stringify(tinybirdPayload)).not.toMatch(
            /application\/json|example.com|unexpected content type/,
        );
        expect(tinybirdPayload).not.toHaveProperty("upstream_status");
    });

    it("does not mask 5xx errors when no route matched", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );
        const app = new Hono<Env>();
        app.notFound((c) => {
            c.set("log", {
                error: vi.fn(),
                trace: vi.fn(),
                warn: vi.fn(),
            } as never);
            return handleError(new HTTPException(500), c);
        });
        app.onError(handleError);

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request(
                "https://gen.pollinations.ai/unmatched?x=1&key=sk_secret&token=secret_token",
            ),
            {
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toMatchObject({
            success: false,
            error: {
                code: "INTERNAL_ERROR",
            },
        });

        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            route_path: "unmatched",
            status: 500,
            error_class: "Error",
        });
        expect(JSON.stringify(tinybirdPayload)).not.toMatch(
            /sk_secret|secret_token|\/unmatched/,
        );
    });

    it("excludes free text, credentials, path values and queries from error telemetry", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const app = new Hono<Env>();
        app.post("/body-error/:prompt", () => {
            throw new Error("body failure");
        });
        app.onError(handleError);

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request(
                "https://gen.pollinations.ai/body-error/path_secret?api_key=query_secret",
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        messages: [
                            { role: "user", content: "free_text_secret" },
                        ],
                        bearerToken: "sk_body_secret",
                        authorization: "Bearer body_secret",
                        nested: {
                            api_key: "nested_api_secret",
                            apiKey: "nested_api_key_secret",
                            token: "nested_token_secret",
                            keep: "visible",
                        },
                        items: [
                            {
                                key: "array_key_secret",
                                access_token: "array_access_secret",
                                accessToken: "array_access_token_secret",
                            },
                        ],
                    }),
                },
            ),
            {
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(500);
        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload.route_path).toBe("/body-error/:prompt");
        expect(tinybirdPayload).not.toHaveProperty("request_inputs");
        expect(JSON.stringify(tinybirdPayload)).not.toMatch(
            /_secret|body failure|visible/,
        );
    });

    it("does not require logger middleware state for 5xx errors", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        const app = new Hono<Env>();
        app.get("/before-logger", () => {
            throw new Error("pre-logger failure");
        });
        app.onError(handleError);

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/before-logger"),
            {
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toMatchObject({
            success: false,
            error: {
                code: "INTERNAL_ERROR",
                message:
                    "Oh snap, something went wrong on our end. We're on it!",
            },
        });

        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            route_path: "/before-logger",
            status: 500,
            error_class: "Error",
        });
    });

    it("redacts a database error's SQL text and bound params from the 500 body", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                tinybirdRequests.push(new Request(input, init));
                return new Response("ok");
            },
        );

        // Drizzle/D1 failures carry the query and its params in the message.
        const leaked =
            'Failed query: select "apikey"."key" from "apikey" where "apikey"."key" = ?\nparams: 0123456789abcdef';

        const app = new Hono<Env>();
        app.get("/db-failure", () => {
            throw new Error(leaked);
        });
        // A text request's agent lookup fails inside the text boundary, which
        // wraps the same message in an UpstreamError 500.
        app.get("/wrapped-db-failure", () => throwTextError(new Error(leaked)));
        app.onError(handleError);

        for (const path of ["/db-failure", "/wrapped-db-failure"]) {
            const ctx = createExecutionContext();
            const response = await app.fetch(
                new Request(`https://gen.pollinations.ai${path}`),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(500);
            const body = (await response.json()) as {
                error: { message: string; code: string };
            };
            expect(body.error).toMatchObject({
                code: "INTERNAL_ERROR",
                message:
                    "Oh snap, something went wrong on our end. We're on it!",
            });
            expect(JSON.stringify(body)).not.toContain("apikey");
            expect(JSON.stringify(body)).not.toContain("params:");
        }

        expect(tinybirdRequests).toHaveLength(2);
        for (const request of tinybirdRequests) {
            const payload = (await request.json()) as Record<string, unknown>;
            expect(payload.message).toBe("D1_ERROR");
            expect(JSON.stringify(payload)).not.toContain("params:");
        }
    });

    it.each([
        ["D1 DB is overloaded. Requests queued for too long.", "overloaded"],
        [
            "D1 DB is overloaded. Too many resources consumed within a 10 second window",
            "resource_limit",
        ],
        ["D1 DB reset because its code was updated.", "reset"],
        ["D1 DB exceeded its CPU time limit and was reset.", "reset"],
        ["Network connection lost.", "network"],
        ["no such column: reset", undefined],
    ])("labels the D1 failure %j without its query text", (message, kind) => {
        const d1 = new Error(`D1_ERROR: ${message}`);
        const label = kind ? `D1_ERROR: ${kind}` : "D1_ERROR";
        expect(errorCategory(d1)).toBe(label);
        // Drizzle puts the SQL and bound params in the wrapping message;
        // params that read like another D1 failure must not change the label.
        for (const param of ["secret", "was reset", "requests queued"]) {
            const drizzle = new Error(
                `Failed query: select * from t where p = ?\nparams: ${param}`,
                { cause: d1 },
            );
            expect(errorCategory(drizzle)).toBe(label);
        }
    });

    it.each([
        [
            "The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response. Refer to: https://developers.cloudflare.com/workers/observability/errors/",
            "worker_hung",
        ],
        [
            "Refusing to store empty generated media",
            "Refusing to store empty generated media",
        ],
    ])("names the Media write failure %j", (message, label) => {
        expect(errorCategory(new Error(message))).toBe(label);
    });

    it.each([
        [
            "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
            "output_limit_too_low",
        ],
        [
            "400 Bad Request: azure-openai error: max_tokens must be at least 2 for this deployment.",
            "output_limit_too_low",
        ],
        [
            "400 Bad Request: azure-openai error: Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.",
            "output_limit_too_low",
        ],
        // A limit above the maximum is not too low.
        [
            "max_tokens must be at least 1 and at most 4096, got 8192",
            "upstream_error",
        ],
        [
            "max_tokens must be at least 16, and at most 4096, got 8192",
            "upstream_error",
        ],
        [
            "max_tokens must be at least 16 (and at most 4096), got 8192",
            "upstream_error",
        ],
        [
            "Unsupported parameter: 'stop' is not supported with this model.",
            "unsupported_parameter",
        ],
        [
            "Unsupported value: 'temperature' does not support 0.5 with this model.",
            "unsupported_parameter",
        ],
        [
            "Invalid 'temperature': integer below minimum value.",
            "upstream_error",
        ],
    ])("labels the provider 400 %j", (message, label) => {
        const error = new UpstreamError(400, {
            upstreamStatus: 400,
            responseBody: JSON.stringify({ error: { message } }),
        });
        expect(errorCategory(error)).toBe(label);
    });

    it.each([
        [JSON.stringify({ detail: "Queue full" }), "queue_full"],
        [JSON.stringify({ detail: "Model not loaded" }), "upstream_error"],
        // A typed refusal outranks the queue text.
        [
            JSON.stringify({ detail: "Queue full", error_type: "refusal" }),
            "content_filtered",
        ],
        // Only the GPU worker's JSON shape counts, not any matching text.
        ["Queue full", "upstream_error"],
    ])("labels a GPU worker 503 %s", (responseBody, label) => {
        const error = UpstreamError.fromProvider(503, {
            message: "Image backend rejected request with status 503",
            responseBody,
            requestUrl: new URL("https://flux.example.test/generate"),
        });
        expect(errorCategory(error)).toBe(label);
    });

    it("discards unrecognized diagnostics even from an untyped caller", () => {
        const error = UpstreamError.fromProvider(
            502,
            JSON.parse('{"diagnostic":"gemini_private-output"}'),
        );
        expect(errorCategory(error)).toBe("upstream_error");
    });

    it("labels our concurrency limit as a rate limit, not billing", () => {
        const error = new PaymentRequiredError(
            "CONCURRENCY_LIMIT",
            "Wait for one to finish, or buy a credit pack.",
            "https://enter.pollinations.ai/top-up",
            true,
            429,
        );
        expect(errorCategory(error)).toBe("rate_limited");
    });

    it("keeps an empty GPU pool an outage, not a full queue", () => {
        const error = UpstreamError.fromProvider(503, {
            message: "No active flux servers available",
        });
        expect(errorCategory(error)).toBe("upstream_error");
    });

    it.each([
        [
            {
                error: {
                    message: "Provider returned error",
                    metadata: { error_type: "refusal" },
                },
            },
            "content_filtered",
        ],
        [
            {
                error: { message: "Provider returned error" },
                error_type: "content_policy_violation",
            },
            "content_filtered",
        ],
        [
            {
                error: {
                    message: "Request blocked by the content filter guardrail",
                    metadata: { error_type: "permission_denied" },
                },
            },
            "authentication",
        ],
    ])("labels an OpenRouter 403 by its typed error %j", (body, label) => {
        const error = new UpstreamError(502, {
            upstreamStatus: 403,
            responseBody: JSON.stringify(body),
        });
        expect(errorCategory(error)).toBe(label);
    });

    it("labels Gen's own output-limit check without an upstream status", () => {
        const error = new UpstreamError(400, {
            message: "This route requires an output token limit of at least 16",
        });
        expect(errorCategory(error)).toBe("output_limit_too_low");
    });

    it("keeps a provider 5xx mentioning an unsupported parameter on its label", () => {
        const error = new UpstreamError(502, {
            upstreamStatus: 500,
            responseBody: JSON.stringify({
                error: { message: "Unsupported parameter: 'stop'" },
            }),
        });
        expect(errorCategory(error)).toBe("upstream_error");
    });

    it("ignores an output-limit phrase echoed outside the provider error fields", () => {
        const error = new UpstreamError(400, {
            upstreamStatus: 400,
            responseBody: JSON.stringify({
                error: { message: "Invalid request" },
                input: "Tell me why max_tokens must be at least 2",
            }),
        });
        expect(errorCategory(error)).toBe("upstream_error");
    });

    it("asks clients to retry later when D1 is overloaded", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
        const overloaded = new Error(
            "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
        );
        const drizzle = new Error("Failed query: select 1", {
            cause: overloaded,
        });
        const app = new Hono<Env>();
        // Drizzle wraps the D1 error; other paths wrap that in 500s or a 503.
        app.get("/key", () => {
            throw new Error("Failed query: select 1", { cause: overloaded });
        });
        app.get("/balance", () => {
            throw new HTTPException(503, {
                message: "Unable to verify balance. Please try again shortly.",
                cause: overloaded,
            });
        });
        app.get("/upstream", () => {
            throw new UpstreamError(500, {
                message: "Image generation failed",
                cause: drizzle,
            });
        });
        app.get("/wrapped", () => {
            throw new HTTPException(500, { cause: drizzle });
        });
        app.get("/other", () => {
            throw new Error("Failed query: select 1");
        });
        app.onError(handleError);

        const fetchPath = async (path: string) => {
            const ctx = createExecutionContext();
            const response = await app.fetch(
                new Request(`https://gen.pollinations.ai${path}`),
                {
                    ENVIRONMENT: "test",
                    LOG_LEVEL: "debug",
                    LOG_FORMAT: "text",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return response;
        };
        for (const path of ["/key", "/balance", "/upstream", "/wrapped"]) {
            const response = await fetchPath(path);
            expect(response.status).toBe(503);
            expect(response.headers.get("Retry-After")).toBe("5");
        }
        const other = await fetchPath("/other");
        expect(other.status).toBe(500);
        expect(other.headers.get("Retry-After")).toBeNull();
    });

    it.each([
        {
            providerStatus: 429,
            providerError: {
                code: "rate_limit_exceeded",
                message:
                    "Rate limit reached on tokens per min. Please try again in 350ms.",
            },
            status: 503,
            code: "provider_rate_limit",
            retryAfter: "1",
        },
        {
            providerStatus: 429,
            providerError: {
                code: "rate_limit_exceeded",
                message: "Please try again in 350ms.",
            },
            providerHeaders: { "retry-after": "7" },
            status: 503,
            code: "provider_rate_limit",
            retryAfter: "7",
        },
        {
            providerStatus: 429,
            providerError: {
                message: "Too many tokens, please wait before trying again.",
            },
            providerHeaders: { "retry-after-ms": "1800" },
            status: 503,
            code: "provider_rate_limit",
            retryAfter: "2",
        },
        {
            providerStatus: 429,
            providerError: {
                code: "insufficient_quota",
                message: "You exceeded your current quota.",
            },
            status: 502,
            code: "BAD_GATEWAY",
            retryAfter: null,
        },
        {
            providerStatus: 400,
            providerError: {
                code: "context_length_exceeded",
                message: "input too long",
            },
            status: 400,
            code: "context_length_exceeded",
            retryAfter: null,
        },
        {
            providerStatus: 400,
            providerError: {
                message:
                    "azure-openai error: max_tokens must be at least 2 for this deployment.",
            },
            status: 400,
            code: "output_token_limit_exceeded",
            message:
                "The output token limit is too low for this model. Increase the output token limit before retrying.",
            maxTokens: 1,
            retryAfter: null,
        },
    ])(
        "returns $code and appropriate retry guidance through chat",
        async ({
            providerStatus,
            providerError,
            providerHeaders,
            status,
            code,
            message,
            maxTokens,
            retryAfter,
        }) => {
            vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
                Response.json(
                    { error: providerError },
                    {
                        status: providerStatus,
                        headers: providerHeaders as HeadersInit | undefined,
                    },
                ),
            );
            const ctx = createExecutionContext();
            const response = await createTextTestApp().fetch(
                new Request("https://gen.test/v1/chat/completions", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        model: "openai/gpt-5-nano",
                        messages: [{ role: "user", content: "test" }],
                        ...(maxTokens && { max_tokens: maxTokens }),
                    }),
                }),
                {
                    ...env,
                    AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
                    PORTKEY_GATEWAY_URL: "https://portkey.test",
                },
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(status);
            expect(response.headers.get("retry-after")).toBe(retryAfter);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    code,
                    ...(message && { message }),
                    details: { upstreamStatus: providerStatus },
                },
            });
        },
    );

    it("maps text provider 429 to an actionable server error", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url.includes("tinybird.test")) {
                    tinybirdRequests.push(request);
                    return new Response("ok");
                }
                return Response.json(
                    { error: { message: "provider rate limited" } },
                    {
                        status: 429,
                        headers: {
                            authorization: "Bearer must-not-be-recorded",
                            "set-cookie": "session=must-not-be-recorded",
                            "x-debug-detail": "x".repeat(600),
                            "x-generation-id": "gen-openrouter-test",
                            "x-portkey-last-used-option-index":
                                "config.targets[1]",
                            "x-portkey-provider": "openrouter",
                            "x-portkey-retry-attempt-count": "2",
                            "x-portkey-trace-id": "portkey-trace-test",
                        },
                    },
                );
            },
        );

        const ctx = createExecutionContext();
        const incomingRequest = new Request(
            "https://gen.pollinations.ai/v1/chat/completions",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    messages: [{ role: "user", content: "test" }],
                }),
            },
        );
        Object.defineProperty(incomingRequest, "cf", {
            value: { colo: "FRA" },
        });
        const response = await createTextTestApp().fetch(
            incomingRequest,
            {
                AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(502);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                code: "BAD_GATEWAY",
                details: {
                    upstreamHost: "portkey.test",
                    upstreamStatus: 429,
                },
            },
        });
        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            status: 502,
            error_code: "BAD_GATEWAY",
            edge_colo: "FRA",
            upstream_host: "portkey.test",
            upstream_status: 429,
        });
        expect(tinybirdPayload.message).toBe("rate_limited");
        expect(tinybirdPayload).not.toHaveProperty("upstream_headers");
        expect(JSON.stringify(tinybirdPayload)).not.toContain(
            "must-not-be-recorded",
        );
    });

    it("attributes provider error envelopes to the gateway", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url.includes("tinybird.test")) {
                    tinybirdRequests.push(request);
                    return new Response("ok");
                }
                return Response.json({
                    error: { message: "Provider returned an empty response" },
                });
            },
        );

        const ctx = createExecutionContext();
        const response = await createTextTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(502);
        const body = (await response.json()) as {
            error: Record<string, unknown>;
        };
        expect(body).toMatchObject({
            error: {
                code: "BAD_GATEWAY",
                message: "Provider returned an empty response",
                details: {
                    upstreamHost: "portkey.test",
                },
            },
        });
        expect(body.error).not.toHaveProperty("cause");
        expect(body.error.details).not.toHaveProperty("upstreamStatus");

        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            status: 502,
            upstream_host: "portkey.test",
        });
        expect(tinybirdPayload).not.toHaveProperty("upstream_status");
    });

    it("attributes aborted provider requests to the gateway", async () => {
        const tinybirdRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url.includes("tinybird.test")) {
                    tinybirdRequests.push(request);
                    return new Response("ok");
                }
                throw new DOMException(
                    "The operation was aborted",
                    "AbortError",
                );
            },
        );

        const ctx = createExecutionContext();
        const response = await createTextTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(502);
        const body = (await response.json()) as {
            error: { details: Record<string, unknown> };
        };
        expect(body).toMatchObject({
            error: {
                code: "BAD_GATEWAY",
                message: "The operation was aborted",
                details: { upstreamHost: "portkey.test" },
            },
        });
        expect(body.error.details).not.toHaveProperty("upstreamStatus");
        expect(body.error).not.toHaveProperty("cause");

        expect(tinybirdRequests).toHaveLength(1);
        const tinybirdPayload = (await tinybirdRequests[0].json()) as Record<
            string,
            unknown
        >;
        expect(tinybirdPayload).toMatchObject({
            kind: "server_error",
            status: 502,
            upstream_host: "portkey.test",
        });
        expect(tinybirdPayload).not.toHaveProperty("upstream_status");
    });

    it("retains request metadata after public usage filtering", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "chatcmpl_test",
                object: "chat.completion",
                model: "provider-model",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 1,
                    completion_tokens: 1,
                    total_tokens: 2,
                    cost: 0.001,
                },
            }),
        );

        let upstreamRequestUrl: URL | undefined;
        const app = new Hono<Env>();
        app.use("*", requestId());
        app.use("*", logger);
        app.post("/v1/chat/completions", async (c) => {
            const response = await handleChatCompletionLocal(
                c,
                await c.req.json(),
            );
            upstreamRequestUrl = c.var.upstreamRequestUrl;
            return response;
        });
        app.onError(handleError);

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "openai/gpt-5-nano",
                    messages: [{ role: "user", content: "test" }],
                }),
            }),
            {
                AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
            } as CloudflareBindings,
            ctx,
        );

        expect(response.status).toBe(200);
        expect(upstreamRequestUrl?.href).toBe(
            "https://portkey.test/v1/chat/completions",
        );
        const responseText = await response.text();
        expect(responseText).not.toContain("upstreamRequestUrl");
        expect(responseText).not.toContain('"cost"');
    });

    it("codes a rate-limited user image host as a 400 without leaking its status", async () => {
        const fetchRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                fetchRequests.push(request);
                return Response.json(
                    { error: { message: "image host rate limited" } },
                    { status: 429, statusText: "Too Many Requests" },
                );
            },
        );

        const app = new Hono<Env>();
        app.use("*", requestId());
        app.use("*", logger);
        app.post("/v1/chat/completions", async (c) =>
            handleChatCompletionLocal(c, await c.req.json()),
        );
        app.onError(handleError);

        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "nova",
                    messages: [
                        {
                            role: "user",
                            content: [
                                { type: "text", text: "describe this" },
                                {
                                    type: "image_url",
                                    image_url: {
                                        url: "https://example.com/image.png",
                                    },
                                },
                            ],
                        },
                    ],
                }),
            }),
            {
                AWS_ACCESS_KEY_ID: "test_aws_key_id",
                AWS_REGION: "us-east-1",
                AWS_SECRET_ACCESS_KEY: "test_aws_secret",
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(fetchRequests).toHaveLength(1);
        expect(fetchRequests[0].url).toBe("https://example.com/image.png");
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                code: "failed_to_download_image",
                message: expect.stringContaining(
                    "The media server is rate limiting requests",
                ),
                details: {
                    upstreamHost: "example.com",
                    upstreamStatus: 429,
                },
            },
        });
    });

    it("returns 400 for a status-less invalid image URL error from the provider", async () => {
        const fetchRequests: Request[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                fetchRequests.push(new Request(input, init));
                return Response.json({
                    error: {
                        message:
                            "The image URL must be a valid and downloadable URL or look like data:<MIMEType>;base64,<YOUR-BASE64-CONTENT>",
                    },
                });
            },
        );

        const ctx = createExecutionContext();
        const response = await createTextTestApp().fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gemma",
                    messages: [
                        {
                            role: "user",
                            content: [
                                { type: "text", text: "describe this" },
                                {
                                    type: "image_url",
                                    image_url: { url: "not-a-valid-image" },
                                },
                            ],
                        },
                    ],
                }),
            }),
            {
                ENVIRONMENT: "test",
                LOG_LEVEL: "debug",
                LOG_FORMAT: "text",
                OPENROUTER_API_KEY: "test_openrouter_key",
                PORTKEY_GATEWAY_URL: "https://portkey.test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            } as CloudflareBindings,
            ctx,
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            status: 400,
            error: {
                code: "BAD_REQUEST",
                message:
                    "The image URL must be a valid and downloadable URL or look like data:<MIMEType>;base64,<YOUR-BASE64-CONTENT>",
                details: {
                    upstreamHost: "openrouter.ai",
                },
            },
        });
        expect(fetchRequests).toHaveLength(1);
        expect(fetchRequests[0].url).toBe(
            "https://openrouter.ai/api/v1/chat/completions",
        );
    });
});

describe("published 400 error schema", () => {
    it("accepts upstream details", () => {
        const result = createErrorResponseSchema(400).safeParse({
            status: 400,
            success: false,
            error: {
                code: "BAD_REQUEST",
                message:
                    "The image URL must be a valid and downloadable URL or look like data:<MIMEType>;base64,<YOUR-BASE64-CONTENT>",
                timestamp: new Date().toISOString(),
                details: {
                    name: "UpstreamError",
                    upstreamStatus: 400,
                    upstreamHost: "openrouter.ai",
                    upstreamBody: "{}",
                },
            },
        });
        expect(result.success).toBe(true);
    });

    it("accepts validation details", () => {
        const result = createErrorResponseSchema(400).safeParse({
            status: 400,
            success: false,
            error: {
                code: "BAD_REQUEST",
                message: "Validation failed",
                timestamp: new Date().toISOString(),
                details: {
                    name: "ZodError",
                    formErrors: [],
                    fieldErrors: { model: ["Required"] },
                },
            },
        });
        expect(result.success).toBe(true);
    });
});

it.each([
    ["infra_watch_early_errors", earlyErrorsPipe],
    ["infra_watch_model_sample", modelSamplePipe],
])("%s keeps every recorded Responses failure code", (_name, pipe) => {
    expect(
        RESPONSE_ERROR_CODES.filter((code) => !pipe.includes(`'${code}'`)),
    ).toEqual([]);
});
