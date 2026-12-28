import { env } from "cloudflare:test";
import { validator } from "@shared/middleware/validator.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import {
    type CreateResponseRequest,
    CreateResponseRequestSchema,
    CreateResponseResponseSchema,
    ResponseUsageSchema,
} from "@shared/schemas/openai.ts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import { resolveModelDefinition } from "@/middleware/model.ts";
import {
    callDirectResponses,
    type DirectResponsesTarget,
    resolveDirectResponsesTarget,
    responsesTargetFromConfig,
} from "@/text/responses/client.ts";
import { generateCreateResponse } from "@/text/responses/handler.ts";
import {
    buildDirectResponsesRequestBody,
    validateDirectResponsesRequest,
} from "@/text/responses/request.ts";
import {
    createResponsesStreamUsageValidator,
    requireResponsesStreamUsage,
} from "@/text/responses/stream.ts";
import {
    getResponsesEventUsage,
    isResponsesFailure,
    normalizeResponsesTerminalEvent,
} from "@/text/responses/tracking.ts";
import { isRetryableFallbackError } from "../../src/fallback.ts";

const encoder = new TextEncoder();

function request(
    overrides: Partial<CreateResponseRequest> = {},
): CreateResponseRequest {
    return {
        model: "qwen/qwen3.8-flash",
        input: "Hello",
        stream: false,
        store: false,
        safe: "false",
        ...overrides,
    };
}

function authorizedTarget(
    directRequest: CreateResponseRequest,
): DirectResponsesTarget {
    const target = resolveDirectResponsesTarget(
        "qwen/qwen3.8-flash",
        directRequest,
    );
    if (!target) throw new Error("expected direct target");
    return {
        ...target,
        authConfigured: true,
        headers: { Authorization: "Bearer dashscope-test-key" },
    };
}

describe("direct Responses transport", () => {
    it("signs the exact Responses payload for Bedrock without bearer authentication", async () => {
        const target = responsesTargetFromConfig("global.openai.gpt-6-luna", {
            provider: "bedrock",
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            "aws-access-key-id": "test-access-key",
            "aws-secret-access-key": "test-secret-key",
            "aws-region": "us-east-1",
            serviceTier: "default",
        });
        if (!target) throw new Error("expected Bedrock target");
        expect(target.authConfigured).toBe(true);
        await callDirectResponses(request(), target, async (url, init) => {
            expect(url).toBe(target.endpoint);
            expect(init?.redirect).toBe("manual");
            const headers = new Headers(init?.headers);
            expect(headers.get("authorization")).toMatch(
                /^AWS4-HMAC-SHA256 Credential=test-access-key\/\d{8}\/us-east-1\/bedrock\/aws4_request,/,
            );
            const digest = await crypto.subtle.digest(
                "SHA-256",
                encoder.encode(String(init?.body)),
            );
            expect(headers.get("x-amz-content-sha256")).toBe(
                Array.from(new Uint8Array(digest), (byte) =>
                    byte.toString(16).padStart(2, "0"),
                ).join(""),
            );
            expect(headers.get("api-key")).toBeNull();
            expect(JSON.parse(String(init?.body))).toMatchObject({
                model: "global.openai.gpt-6-luna",
                service_tier: "default",
                store: false,
            });
            return Response.json({});
        });
    });

    it("rejects incomplete AWS credentials before sending a Responses request", async () => {
        const target = responsesTargetFromConfig("global.openai.gpt-6-luna", {
            provider: "bedrock",
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            "aws-access-key-id": "test-access-key",
            "aws-region": "us-east-1",
        });
        if (!target) throw new Error("expected Bedrock target");
        const fetcher = vi.fn();
        await expect(
            callDirectResponses(request(), target, fetcher),
        ).rejects.toMatchObject({ status: 500 });
        expect(fetcher).not.toHaveBeenCalled();
    });

    it.each([
        ["openai/gpt-5.4", "max", "xhigh"],
        ["openai/gpt-5.4-nano", "max", "xhigh"],
        ["openai/gpt-5.4-mini", "max", "xhigh"],
        ["openai/gpt-5.4-mini:openai", "max", "xhigh"],
        ["openai/gpt-5.5", "max", "xhigh"],
        ["openai/gpt-5.5:aws", "max", "xhigh"],
        ["openai/gpt-5.5", "minimal", "low"],
        ["openai/gpt-5.5:aws", "minimal", "low"],
        ["openai/gpt-5.3-codex", "max", "xhigh"],
        ["openai/gpt-6-astra", "none", "low"],
        ["openai/gpt-6.1-sol", "none", "low"],
        ["openai/gpt-5-nano", "max", "high"],
        ["openai/gpt-5-nano:openrouter:azure", "max", "high"],
        ["openai/gpt-6-sol", "none", "none"],
        ["openai/gpt-6-sol", "minimal", "low"],
        ["openai/gpt-6-astra:aws", "none", "none"],
        ["openai/gpt-6-astra:aws", "minimal", "low"],
        ["openai/gpt-5.3-codex:openai", "minimal", "low"],
        ["openai/gpt-oss-20b", "minimal", "minimal"],
        ["z-ai/glm-5.4:openrouter:primeintellect", "none", "low"],
        ["reflection/beam-1.0:openrouter", "none", "low"],
        ...[
            "openai/gpt-6.2-astra",
            "openai/gpt-6.2-astra:aws",
            "openai/gpt-6.2-astra:openai",
            "openai/gpt-6.2-sol",
            "openai/gpt-6.2-sol:aws",
            "openai/gpt-6.2-sol:openai",
        ].flatMap((model) => [
            [model, "none", "low"],
            [model, "minimal", "low"],
            [model, "high", "high"],
        ]),
    ])(
        "forwards native Responses effort for %s from %s to %s",
        (model, supplied, expected) => {
            const input = request({
                model,
                reasoning: { effort: supplied, summary: "auto" },
            });
            const target = resolveDirectResponsesTarget(model, input);
            if (!target) throw new Error("expected direct target");
            expect(
                buildDirectResponsesRequestBody(input, target),
            ).toMatchObject({
                reasoning: { effort: expected, summary: "auto" },
            });
            expect(input.reasoning?.effort).toBe(supplied);
        },
    );

    it("pins the GPT-5 Nano Responses fallback to OpenRouter Azure Standard", () => {
        const input = request({
            model: "openai/gpt-5-nano:openrouter:azure",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected direct OpenRouter target");
        expect(target.endpoint).toBe("https://openrouter.ai/api/v1/responses");
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "openai/gpt-5-nano-2025-08-07",
            service_tier: "default",
            provider: { only: ["azure"], allow_fallbacks: false },
            store: false,
        });
    });
    it("isolates GLM 5.2 team credentials and pins recovery to Z.ai", () => {
        vi.stubEnv("DEEPINFRA_TEAM_API_KEY", "test-team");
        vi.stubEnv("DEEPINFRA_API_KEY", "test-existing");
        try {
            const input = request({ model: "z-ai/glm-5.2" });
            const primary = resolveDirectResponsesTarget(input.model, input);
            const existing = resolveDirectResponsesTarget(
                "openai/gpt-oss-20b",
                input,
            );
            const fallback = resolveDirectResponsesTarget(
                "z-ai/glm-5.2:openrouter:z-ai-fp8",
                input,
            );
            expect(primary?.model).toBe("zai-org/GLM-5.2");
            expect(primary?.headers.Authorization === "Bearer test-team").toBe(
                true,
            );
            expect(
                existing?.headers.Authorization === "Bearer test-existing",
            ).toBe(true);
            expect(fallback?.endpoint).toBe(
                "https://openrouter.ai/api/v1/responses",
            );
            expect(fallback?.defaults.provider).toMatchObject({
                only: ["z-ai/fp8"],
                allow_fallbacks: false,
            });

            vi.stubEnv("DEEPINFRA_TEAM_API_KEY", undefined);
            expect(
                resolveDirectResponsesTarget(input.model, input)
                    ?.authConfigured,
            ).toBe(false);
        } finally {
            vi.unstubAllEnvs();
        }
    });
    it("keeps GPT-4o Mini on its quoted Standard tier for native Responses", () => {
        const input = request({
            model: "openai/gpt-4o-mini",
            service_tier: "priority",
        });
        const primary = resolveDirectResponsesTarget(input.model, input);
        if (!primary) throw new Error("expected direct OpenAI target");
        expect(primary.endpoint).toBe("https://api.openai.com/v1/responses");
        expect(buildDirectResponsesRequestBody(input, primary)).toMatchObject({
            model: "gpt-4o-mini",
            service_tier: "default",
            store: false,
        });
        const fallback = resolveDirectResponsesTarget(
            "openai/gpt-4o-mini:openrouter:openai",
            input,
        );
        expect(fallback?.endpoint).toBe(
            "https://openrouter.ai/api/v1/responses",
        );
        expect(fallback?.defaults.provider).toEqual({
            only: ["openai"],
            ignore: ["cloudflare"],
            allow_fallbacks: false,
        });
    });
    it("keeps gpt-6-astra recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-6-astra:aws",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected AWS Responses target");
        expect(target.endpoint).toBe(
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        );
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "global.openai.gpt-6-astra",
            service_tier: "default",
            store: false,
        });
    });

    it.each([
        ["moonshotai/kimi-k3.1-pro-highspeed", "kimi-k3p1-pro-ultrafast"],
        ["minimax/minimax-m3", "minimax-m3"],
    ])(
        "turns reasoning off into effort none on %s's direct Responses body",
        async (model, deployment) => {
            // The reported case (#24115) reported reasoning tokens while asking
            // for no reasoning: providers on the direct route read only
            // `effort`, so `enabled: false` on its own left thinking at its
            // default.
            const offRequest = request({
                model,
                reasoning: { enabled: false, effort: "high" },
            });
            const offTarget = resolveDirectResponsesTarget(model, offRequest);
            if (!offTarget) throw new Error("expected direct target");
            expect(
                buildDirectResponsesRequestBody(offRequest, offTarget),
            ).toMatchObject({ reasoning: { enabled: false, effort: "none" } });

            const fetcher = vi.fn(
                async (_input: RequestInfo | URL, init?: RequestInit) => {
                    expect(JSON.parse(String(init?.body))).toMatchObject({
                        model: deployment,
                        reasoning: { enabled: false, effort: "none" },
                    });
                    return new Response("{}", { status: 500 });
                },
            );
            await callDirectResponses(
                offRequest,
                {
                    ...offTarget,
                    authConfigured: true,
                    headers: { Authorization: "Bearer fireworks-test-key" },
                },
                fetcher,
            ).catch(() => undefined);
            expect(fetcher).toHaveBeenCalledOnce();

            // An explicit level still reaches the provider unchanged.
            const levelRequest = request({
                model,
                reasoning: { enabled: true, effort: "high" },
            });
            const levelTarget = resolveDirectResponsesTarget(
                model,
                levelRequest,
            );
            if (!levelTarget) throw new Error("expected direct target");
            expect(
                buildDirectResponsesRequestBody(levelRequest, levelTarget),
            ).toMatchObject({ reasoning: { enabled: true, effort: "high" } });
        },
    );

    it("drops a caller's processing tier on unpinned native Responses routes", () => {
        const input = request({
            model: "minimax/minimax-m3",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected direct Fireworks target");
        expect(target.endpoint).toBe(
            "https://api.fireworks.ai/inference/v1/responses",
        );
        expect(
            buildDirectResponsesRequestBody(input, target),
        ).not.toHaveProperty("service_tier");
    });

    it("keeps gpt-5.4-nano recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.4-nano:openai",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected direct OpenAI target");
        expect(target.endpoint).toBe("https://api.openai.com/v1/responses");
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "gpt-5.4-nano-2026-03-17",
            service_tier: "default",
            store: false,
        });
    });

    it("keeps gpt-5.6-sol recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.6-sol:aws",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected AWS Responses target");
        expect(target.endpoint).toBe(
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        );
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "global.openai.gpt-5.6-sol",
            service_tier: "default",
            store: false,
        });
    });

    it.each([
        [
            { message: "Your input exceeds the context window of this model." },
            400,
            "context_length_exceeded",
            false,
        ],
        [
            {
                message:
                    "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
            },
            // A stream failure carries no provider status: keep its fallback.
            502,
            undefined,
            true,
        ],
        [
            { message: "Too many tokens, please wait before trying again." },
            503,
            "provider_rate_limit",
            true,
        ],
    ] as const)(
        "classifies a buffered provider error before deciding fallback: %j",
        async (providerError, status, code, retryable) => {
            const input = request();
            const event = JSON.stringify({ type: "error", ...providerError });
            const error = await callDirectResponses(
                input,
                { ...authorizedTarget(input), streamUpstream: true },
                async () => new Response(`data: ${event}\n\n`),
            ).catch((thrown) => thrown);
            expect(error.status).toBe(status);
            expect(error.errorCode).toBe(code);
            expect(isRetryableFallbackError(error)).toBe(retryable);
        },
    );

    it.each(["openai/gpt-6.2-astra:openai", "openai/gpt-6.2-sol:openai"])(
        "sends the inherited token floor on %s",
        async (model) => {
            const input = request({ model, max_output_tokens: 1 });
            const target = resolveDirectResponsesTarget(model, input);
            if (!target) throw new Error("expected OpenAI fallback");
            await callDirectResponses(
                input,
                { ...target, authConfigured: true },
                async (_, init) => {
                    expect(
                        JSON.parse(String(init?.body)).max_output_tokens,
                    ).toBe(16);
                    return Response.json({ id: "resp_test" });
                },
            );
            expect(input.max_output_tokens).toBe(1);
        },
    );

    it("still enforces a stricter provider minimum after applying the floor", async () => {
        const input = request({ max_output_tokens: 1 });
        const fetcher = vi.fn<typeof fetch>();
        await expect(
            callDirectResponses(
                input,
                {
                    ...authorizedTarget(input),
                    outputTokenFloor: 16,
                    minOutputTokens: 32,
                },
                fetcher,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "output_token_limit_exceeded",
        });
        expect(fetcher).not.toHaveBeenCalled();
    });

    it("rejects a limit below the route minimum before calling the provider", async () => {
        const input = request({ max_output_tokens: 1 });
        const fetcher = vi.fn<typeof fetch>();
        await expect(
            callDirectResponses(
                input,
                { ...authorizedTarget(input), minOutputTokens: 16 },
                fetcher,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "output_token_limit_exceeded",
            message: "This route requires an output token limit of at least 16",
        });
        expect(fetcher).not.toHaveBeenCalled();
    });

    it.each([
        [400, 400, "output_token_limit_exceeded", false],
        [429, 502, undefined, true],
        [500, 500, undefined, true],
    ] as const)(
        "types a provider %s output-limit rejection only as a 400",
        async (providerStatus, status, code, retryable) => {
            const input = request({ max_output_tokens: 1 });
            const error = await callDirectResponses(
                input,
                authorizedTarget(input),
                async () =>
                    Response.json(
                        {
                            error: {
                                message:
                                    "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
                            },
                        },
                        { status: providerStatus },
                    ),
            ).catch((thrown) => thrown);
            expect(error).toMatchObject({
                status,
                upstreamStatus: providerStatus,
            });
            expect(error.errorCode).toBe(code);
            expect(isRetryableFallbackError(error)).toBe(retryable);
        },
    );

    it("preserves the complete raw provider error envelope", async () => {
        const directRequest = request();
        const body = JSON.stringify(
            {
                error: { message: "Rate limited" },
                token: "test-only",
                trace: "x".repeat(20000),
            },
            null,
            2,
        );
        const fetcher = vi.fn(async () => new Response(body, { status: 429 }));
        await expect(
            callDirectResponses(
                directRequest,
                authorizedTarget(directRequest),
                fetcher,
            ),
        ).rejects.toMatchObject({
            status: 502,
            upstreamStatus: 429,
            responseBody: body,
        });
    });

    it("keeps an Azure prompt refusal terminal while preserving its upstream status", async () => {
        const input = request();
        await expect(
            callDirectResponses(input, authorizedTarget(input), async () =>
                Response.json(
                    { error: { code: "content_filter" } },
                    { status: 400 },
                ),
            ),
        ).rejects.toMatchObject({ status: 422, upstreamStatus: 400 });
    });

    it.each(["openai/gpt-5.6-luna:aws", "openai/gpt-5.6-luna:openai"])(
        "checks the output cap before sending to %s",
        async (model) => {
            const input = request({ model, stream: true });
            const target = resolveDirectResponsesTarget(model, input);
            if (!target) throw new Error("expected a direct Responses target");
            const fetcher = vi.fn(
                async () => new Response("data: [DONE]\\n\\n"),
            );
            const send = (limit: number) =>
                callDirectResponses(
                    { ...input, max_output_tokens: limit },
                    { ...target, aws: undefined, authConfigured: true },
                    fetcher,
                );
            for (const limit of [1, 15]) {
                await expect(send(limit)).rejects.toMatchObject({
                    status: 400,
                    upstreamStatus: undefined,
                    message: expect.stringContaining("at least 16"),
                });
            }
            expect(fetcher).not.toHaveBeenCalled();
            await send(16);
            expect(fetcher).toHaveBeenCalledOnce();
        },
    );

    it("keeps gpt-5.6-luna recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.6-luna:aws",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected AWS Responses target");
        expect(target.endpoint).toBe(
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        );
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "global.openai.gpt-5.6-luna",
            service_tier: "default",
            store: false,
        });
    });

    it("keeps a managed agent's caller-facing status instead of remapping it", async () => {
        const directRequest = request();
        const body = JSON.stringify({
            error: {
                message:
                    "Model 'openai/gpt-5-nano' is not allowed for this API key",
                code: "agent_error",
            },
        });
        const fetcher = vi.fn(async () => new Response(body, { status: 403 }));
        await expect(
            callDirectResponses(
                directRequest,
                {
                    ...authorizedTarget(directRequest),
                    callerFacingStatus: true,
                },
                fetcher,
            ),
        ).rejects.toMatchObject({
            status: 403,
            upstreamStatus: 403,
            message:
                "Model 'openai/gpt-5-nano' is not allowed for this API key",
        });
    });

    it.each([
        ["store", { store: true }],
        ["previous_response_id", { previous_response_id: "resp_previous" }],
        ["conversation", { conversation: "conv_previous" }],
        ["background", { background: true }],
        ["n", { n: 2 }],
    ])("rejects unsupported state or fan-out: %s", (_name, field) => {
        expect(() =>
            CreateResponseRequestSchema.parse({
                model: "qwen/qwen3.8-flash",
                input: "Hello",
                ...field,
            }),
        ).toThrow();
    });

    it("keeps gpt-5.4 recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.4:aws",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected global AWS target");
        expect(target.endpoint).toBe(
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        );
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "global.openai.gpt-5.4",
            service_tier: "default",
            store: false,
        });
    });

    it("rejects hosted tools without adapting or dropping them", () => {
        expect(() =>
            CreateResponseRequestSchema.parse({
                model: "qwen/qwen3.8-flash",
                input: "Hello",
                tools: [{ type: "web_search_preview" }],
            }),
        ).toThrow();
    });

    it("keeps gpt-5.4-mini recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.4-mini:openai",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected direct OpenAI target");
        expect(target.endpoint).toBe("https://api.openai.com/v1/responses");
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "gpt-5.4-mini-2026-03-17",
            service_tier: "default",
            store: false,
        });
    });

    it("accepts harmless stateless include and truncation options", () => {
        expect(
            CreateResponseRequestSchema.parse({
                model: "qwen/qwen3.8-flash",
                input: "Hello",
                include: ["message.output_text.logprobs"],
                truncation: "auto",
            }),
        ).toMatchObject({
            include: ["message.output_text.logprobs"],
            truncation: "auto",
        });
    });

    it("keeps gpt-5.6-terra recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.6-terra:aws",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected AWS Responses target");
        expect(target.endpoint).toBe(
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        );
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "global.openai.gpt-5.6-terra",
            service_tier: "default",
            store: false,
        });
    });

    it.each([undefined, "30m", "12h", null, 30])(
        "checks breakpoint TTL %s on input and tools",
        (ttl) => {
            const prompt_cache_breakpoint = { mode: "explicit", ttl };
            for (const fields of [
                {
                    input: [
                        {
                            role: "user",
                            prompt_cache_breakpoint,
                            content: "prefix",
                        },
                    ],
                },
                {
                    tools: [
                        {
                            type: "function",
                            name: "test",
                            prompt_cache_breakpoint,
                        },
                    ],
                },
            ]) {
                const parsed = CreateResponseRequestSchema.parse({
                    ...request(),
                    ...fields,
                });
                const validate = () => validateDirectResponsesRequest(parsed);
                if (ttl === undefined || ttl === "30m")
                    expect(validate).not.toThrow();
                else expect(validate).toThrow(/30m/);
            }
        },
    );

    it("accepts replayed encrypted reasoning but not stored item references", () => {
        const parsed = CreateResponseRequestSchema.parse({
            model: "qwen/qwen3.8-flash",
            input: [
                {
                    type: "reasoning",
                    summary: [],
                    encrypted_content: "opaque-state",
                },
            ],
            include: ["reasoning.encrypted_content"],
            client_metadata: { session_id: "codex-session" },
        });
        expect(() => validateDirectResponsesRequest(parsed)).not.toThrow();
        const target = resolveDirectResponsesTarget(
            "qwen/qwen3.8-flash",
            parsed,
        );
        if (!target) throw new Error("expected direct target");
        const body = buildDirectResponsesRequestBody(parsed, target);
        expect(body).toMatchObject({
            include: ["reasoning.encrypted_content"],
            input: parsed.input,
        });
        expect(body).not.toHaveProperty("client_metadata");

        expect(() =>
            validateDirectResponsesRequest(
                request({
                    input: [{ type: "item_reference", id: "item_123" }],
                }),
            ),
        ).toThrow(/Stored response items/);
    });

    it("keeps gpt-5.3-codex recovery on Standard in native Responses", () => {
        const input = request({
            model: "openai/gpt-5.3-codex:openai",
            service_tier: "priority",
        });
        const target = resolveDirectResponsesTarget(input.model, input);
        if (!target) throw new Error("expected direct OpenAI target");
        expect(target.endpoint).toBe("https://api.openai.com/v1/responses");
        expect(buildDirectResponsesRequestBody(input, target)).toMatchObject({
            model: "gpt-5.3-codex",
            service_tier: "default",
            store: false,
        });
    });

    it("resolves only explicit direct Responses targets", () => {
        expect(
            resolveDirectResponsesTarget("qwen/qwen3.8-flash", request()),
        ).toEqual(
            expect.objectContaining({
                authConfigured: false,
                endpoint:
                    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/responses",
                model: "qwen3.8-flash",
                defaults: expect.objectContaining({
                    max_output_tokens: 64000,
                }),
            }),
        );
        expect(
            resolveDirectResponsesTarget(
                "step-flash",
                request({ model: "step-flash" }),
            ),
        ).toBeNull();
        // Alibaba's Responses API ignores these models' reasoning limits.
        for (const model of ["qwen/qwen3.7-plus", "qwen/qwen3.7-flash"]) {
            expect(resolveDirectResponsesTarget(model, request())).toBeNull();
        }
    });

    it.each([
        ["required", "required", "none"],
        ["function object", { type: "function", name: "lookup" }, "none"],
        ["auto", "auto", "high"],
    ])(
        "normalizes Qwen3.8 Max 0902 reasoning for %s tool choice",
        (_label, toolChoice, expectedEffort) => {
            const directRequest = request({
                model: "qwen/qwen3.8-max-0902",
                reasoning: { effort: "high" },
                tool_choice: toolChoice,
            });
            const target = resolveDirectResponsesTarget(
                directRequest.model,
                directRequest,
            );
            if (!target) throw new Error("expected direct target");

            expect(
                buildDirectResponsesRequestBody(directRequest, target),
            ).toMatchObject({
                reasoning: { effort: expectedEffort },
                tool_choice: toolChoice,
            });
        },
    );

    it("passes Responses JSON directly with only target resolution and defaults", async () => {
        const body = {
            id: "resp_test",
            object: "response",
            model: "qwen/qwen3.8-flash",
            status: "completed",
            output: [],
            usage: {
                input_tokens: 12,
                input_tokens_details: { cached_tokens: 2 },
                output_tokens: 7,
                output_tokens_details: { reasoning_tokens: 3 },
                total_tokens: 19,
            },
        };
        const fetcher = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                const upstreamBody = JSON.parse(String(init?.body));
                expect(upstreamBody).toMatchObject({
                    model: "qwen3.8-flash",
                    input: "Hello",
                    store: false,
                    max_output_tokens: 64000,
                    max_tool_calls: 4,
                    tools: [
                        {
                            type: "function",
                            name: "lookup",
                            parameters: { type: "object" },
                        },
                    ],
                });
                expect(upstreamBody).not.toHaveProperty("messages");
                expect(new Headers(init?.headers).get("Authorization")).toBe(
                    "Bearer dashscope-test-key",
                );
                expect(init?.signal).toBeUndefined();
                expect(init?.redirect).toBe("manual");
                return Response.json(body);
            },
        );
        const directRequest = request({
            max_tool_calls: 4,
            tools: [
                {
                    type: "function",
                    name: "lookup",
                    parameters: { type: "object" },
                },
            ],
        });
        const result = await callDirectResponses(
            directRequest,
            authorizedTarget(directRequest),
            fetcher,
        );
        await expect(result.response.json()).resolves.toEqual(body);
        expect(fetcher).toHaveBeenCalledOnce();
    });

    it("requires usage in a successful Responses JSON envelope", () => {
        expect(() =>
            CreateResponseResponseSchema.parse({
                id: "resp_without_usage",
                object: "response",
                model: "qwen/qwen3.8-flash",
                status: "completed",
                output: [],
            }),
        ).toThrow();
    });

    it("accepts a failed Responses envelope with null usage", () => {
        expect(
            CreateResponseResponseSchema.parse({
                id: "resp_failed",
                object: "response",
                model: "qwen/qwen3.8-flash",
                status: "failed",
                output: [],
                usage: null,
            }),
        ).toMatchObject({ status: "failed", usage: null });
    });

    it("rejects malformed usage detail fields consumed by billing", () => {
        expect(() =>
            ResponseUsageSchema.parse({
                input_tokens: 12,
                input_tokens_details: { image_tokens: "5" },
                output_tokens: 7,
                total_tokens: 19,
            }),
        ).toThrow();
    });

    it("preserves semantic Responses SSE without a Chat done marker", async () => {
        const upstream =
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"object":"response","model":"qwen/qwen3.8-flash","status":"completed","usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n';
        const directRequest = request({ stream: true });
        const result = await callDirectResponses(
            directRequest,
            authorizedTarget(directRequest),
            async () =>
                new Response(upstream, {
                    headers: { "Content-Type": "text/event-stream" },
                }),
        );

        await expect(result.response.text()).resolves.toBe(upstream);
        expect(upstream).not.toContain("[DONE]");
    });

    it("fails a Responses stream whose terminal event omits usage", () => {
        const upstream =
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"object":"response","model":"qwen/qwen3.8-flash","status":"completed"}}\n\n';
        const validator = createResponsesStreamUsageValidator();

        expect(() => validator.feed(encoder.encode(upstream))).toThrow(
            /omitted valid terminal usage/,
        );
    });

    it("fails a Responses stream that ends without a terminal event", () => {
        const validator = createResponsesStreamUsageValidator();
        validator.feed(
            encoder.encode(
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
            ),
        );

        expect(() => validator.finish()).toThrow(
            /without a terminal usage event/,
        );
    });

    it("accepts an explicit error as a terminal unbillable stream outcome", () => {
        const validator = createResponsesStreamUsageValidator();
        const error = { type: "error", code: "agent_error", message: "failed" };
        validator.feed(
            encoder.encode(`event: error\ndata: ${JSON.stringify(error)}\n\n`),
        );

        expect(() => validator.finish()).not.toThrow();
        expect(isResponsesFailure(error)).toBe(true);
    });

    it("continues event numbering when missing usage fails a stream", async () => {
        const source = new Response(
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial","sequence_number":7}\n\n',
        ).body as ReadableStream<Uint8Array<ArrayBuffer>>;
        const output = await new Response(
            requireResponsesStreamUsage(source),
        ).text();
        expect(output).toContain('"sequence_number":8');
        expect(output).toContain('"code":"usage_missing"');
        expect(output).not.toContain("[DONE]");
    });

    it("ends a stream at an output item gen would reject as history", async () => {
        const done = (item: unknown) =>
            `event: response.output_item.done\ndata: ${JSON.stringify({
                type: "response.output_item.done",
                item,
            })}\n\n`;
        const call = {
            type: "function_call",
            call_id: "call_1",
            name: "web_search",
            arguments: "{}",
        };
        const result = {
            type: "function_call_output",
            call_id: "call_1",
            output: "found",
        };
        for (const bad of [
            // An MCP tool result passed through as an object, not text.
            {
                ...result,
                output: { isError: true, content: [{ type: "text" }] },
            },
            // A second result for a call that already has one.
            result,
        ]) {
            const source = new Response(done(call) + done(result) + done(bad))
                .body as ReadableStream<Uint8Array<ArrayBuffer>>;
            const output = await new Response(
                requireResponsesStreamUsage(source),
            ).text();
            expect(output.split("response.output_item.done")).toHaveLength(
                // Two valid items, each named in its event and data lines.
                5,
            );
            expect(output).toContain('"code":"invalid_output_item"');
        }
        const empty = new Response(
            "event: response.output_item.done\ndata: null\n\n",
        ).body as ReadableStream<Uint8Array<ArrayBuffer>>;
        expect(
            await new Response(requireResponsesStreamUsage(empty)).text(),
        ).toContain('"code":"invalid_output_item"');
    });

    it("accepts response.failed with null usage as an unbillable outcome", () => {
        const validator = createResponsesStreamUsageValidator();
        const failed = {
            type: "response.failed",
            response: { status: "failed", usage: null },
        };
        validator.feed(
            encoder.encode(
                `event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`,
            ),
        );

        expect(() => validator.finish()).not.toThrow();
        expect(isResponsesFailure(failed)).toBe(true);
        expect(getResponsesEventUsage(failed)).toBeNull();
    });

    it("normalizes terminal type from the SSE event field for tracking", () => {
        const event = normalizeResponsesTerminalEvent(
            {
                response: {
                    model: "qwen/qwen3.8-flash",
                    usage: {
                        input_tokens: 2,
                        output_tokens: 1,
                        total_tokens: 3,
                    },
                },
            },
            "response.completed",
        );

        expect(getResponsesEventUsage(event)).toEqual({
            model: "qwen/qwen3.8-flash",
            hasExplicitCacheHit: false,
            usage: expect.objectContaining({
                promptTextTokens: 2,
                completionTextTokens: 1,
            }),
        });
    });
});

it.each([
    [
        {
            tools: [
                {
                    type: "function",
                    name: "weather",
                    parameters: { type: "object", properties: {} },
                },
            ],
        },
        "tool calling",
    ],
    [{ text: { format: { type: "json_object" } } }, "structured output"],
    [{ max_output_tokens: 16385 }, "16384 output tokens"],
])(
    "Scout capability errors use the Responses invalid-request envelope: %j",
    async (options, message) => {
        const app = new Hono<Env>();
        app.use("*", async (c, next) => {
            c.set("model", {
                requested: "llama-scout",
                resolved: "meta/llama-4-scout",
                definition: TEXT_SERVICES["meta/llama-4-scout"],
            });
            await next();
        });
        app.post(
            "/v1/responses",
            validator("json", CreateResponseRequestSchema),
            generateCreateResponse,
        );
        const response = await app.request(
            "/v1/responses",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: "llama-scout",
                    input: "Hello",
                    safe: false,
                    ...options,
                }),
            },
            env,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: {
                type: "invalid_request_error",
                code: "unsupported_parameter",
                message: expect.stringContaining(message),
            },
        });
    },
);

it.each([
    ["z-ai/glm-5.3", "FW-GLM-5.3"],
    ["z-ai/glm-5.3-flash", "FW-GLM-5.3-Flash"],
    ["moonshotai/kimi-k3", "FW-Kimi-K3"],
])(
    "serves %s requests the Chat adapter cannot express on its native fallback",
    async (model, deployment) => {
        const upstream: { url: string; body: Record<string, unknown> }[] = [];
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                const request = new Request(input, init);
                upstream.push({
                    url: request.url,
                    body: await request.json(),
                });
                const response = {
                    id: "resp_test",
                    object: "response",
                    model: deployment,
                    status: "completed",
                    output: [],
                    usage: {
                        input_tokens: 3,
                        output_tokens: 2,
                        total_tokens: 5,
                    },
                };
                // The Azure route always streams upstream.
                return new Response(
                    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
                    { headers: { "Content-Type": "text/event-stream" } },
                );
            });
        try {
            const resolved = await resolveModelDefinition(
                model,
                "generate.text",
                env,
                undefined,
                "/v1/responses",
            );
            const app = new Hono<Env>();
            app.use("*", async (c, next) => {
                c.set("model", resolved);
                await next();
            });
            app.post(
                "/v1/responses",
                validator("json", CreateResponseRequestSchema),
                generateCreateResponse,
            );
            const response = await app.request(
                "/v1/responses",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model,
                        input: "Hello",
                        truncation: "auto",
                    }),
                },
                env,
            );
            expect(response.status, await response.clone().text()).toBe(200);
            expect(upstream).toEqual([
                {
                    url: "https://myceli-prod-eastus.openai.azure.com/openai/v1/responses",
                    body: expect.objectContaining({
                        model: deployment,
                        truncation: "auto",
                    }),
                },
            ]);
        } finally {
            fetchSpy.mockRestore();
        }
    },
);
