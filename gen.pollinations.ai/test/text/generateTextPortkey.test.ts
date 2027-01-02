import { env } from "cloudflare:test";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { openaiUsageToUsage } from "@shared/registry/usage-headers.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withModelFallback } from "../../src/fallback.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";
import { syncTextEnvironment } from "../../src/text/environment.ts";
import { generateTextPortkey } from "../../src/text/generateTextPortkey.js";
import { getChatRequestData } from "../../src/text/requestUtils.ts";
import type { ChatMessage } from "../../src/text/types.js";

const azureModelConfig = {
    provider: "azure-openai",
    "azure-api-key": "test-key",
    "azure-resource-name": "myceli-prod-eastus",
    "azure-deployment-id": "gpt-5.6-luna",
    authKey: "test-key",
    responsesEndpoint:
        "https://myceli-prod-eastus.openai.azure.com/openai/v1/responses",
    responsesAuthHeader: "api-key",
};

afterEach(() => {
    vi.restoreAllMocks();
    syncTextEnvironment(env);
});

describe("generateTextPortkey", () => {
    it.each([
        { status: 429, failures: 1 },
        { status: 503, failures: 1 },
        { status: 503, failures: 2 },
        { status: 400, failures: 1 },
    ])(
        "uses ordinary Kimi failover for $status after $failures failures",
        async ({ status, failures }) => {
            const primary = "moonshotai/kimi-k3" as const;
            const ids = [primary, ...TEXT_SERVICES[primary].fallbacks];
            const upstreams = ["b10-kimi-k3-pilot", "FW-Kimi-K3"];
            const attempts: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const body = JSON.parse(String(init?.body));
                    const headers = new Headers(init?.headers);
                    attempts.push(
                        headers.get("x-portkey-azure-deployment-id") ??
                            String(input),
                    );
                    // Optional controls are forwarded, never used to choose a provider.
                    expect(body.presence_penalty).toBe(0.1);
                    expect(body.logprobs).toBe(true);
                    if (attempts.length === 1) {
                        // The Poland resource is called on its regional host.
                        expect(String(input)).toBe(
                            "https://polandcentral.api.cognitive.microsoft.com/openai/deployments/b10-kimi-k3-pilot/chat/completions?api-version=2024-12-01-preview",
                        );
                        expect(headers.get("api-key")).toBeTruthy();
                        attempts[0] = body.model;
                    }
                    if (attempts.length <= failures) {
                        return Response.json(
                            { error: { message: "Provider rejected request" } },
                            { status },
                        );
                    }
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: "Hello",
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 1,
                            total_tokens: 11,
                        },
                    });
                },
            );
            const run = withModelFallback(
                ids.map((id) => ({
                    id,
                    definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                })),
                ({ id }) =>
                    generateTextPortkey([{ role: "user", content: "Hello" }], {
                        model: id,
                        max_tokens: 128,
                        presence_penalty: 0.1,
                        logprobs: true,
                    }),
            );
            if (status === 400 || failures === ids.length) {
                await expect(run).rejects.toThrow();
            } else {
                expect((await run).candidate.id).toBe(ids[failures]);
            }
            expect(attempts).toEqual(
                upstreams.slice(
                    0,
                    status === 400 ? 1 : Math.min(failures + 1, ids.length),
                ),
            );
        },
    );

    const hy41 = {
        primary: "tencent/hy4.1-flash",
        upstreams: [
            "accounts/fireworks/models/hy4p1-flash",
            "tencent/Hy4.1-flash",
        ],
    } as const;
    const hy4 = {
        primary: "tencent/hy4-flash",
        upstreams: ["accounts/fireworks/models/hy4-flash", "tencent/Hy4-flash"],
    } as const;
    it.each([
        [hy41, {}, "none"],
        [hy41, { reasoning: { exclude: true } }, "none"],
        [hy41, { reasoning: { enabled: false } }, "none"],
        [hy41, { reasoning_effort: "minimal" }, "none"],
        [hy41, { reasoning_effort: "low" }, "high"],
        [hy41, { reasoning: { effort: "high" } }, "high"],
        [hy41, { reasoning: { enabled: true } }, "high"],
        // Fireworks already thinks here; only DeepInfra has to be asked.
        [hy4, {}, undefined, "high"],
        [hy4, { reasoning_effort: "none" }, "none"],
        [hy4, { reasoning_effort: "minimal" }, "none"],
        [hy4, { reasoning_effort: "low" }, "low"],
    ])(
        "keeps thinking the same when Fireworks fails over: %j %j",
        async ({
            primary,
            upstreams,
        }, options, effort, fallbackEffort = effort) => {
            const sent: unknown[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (_input, init) => {
                    const body = JSON.parse(String(init?.body));
                    sent.push([body.model, body.reasoning_effort]);
                    if (sent.length === 1)
                        return new Response("unavailable", { status: 503 });
                    return Response.json({
                        choices: [
                            {
                                message: { role: "assistant", content: "Hi" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 1000,
                            completion_tokens: 1000,
                            total_tokens: 2000,
                            prompt_tokens_details: { cached_tokens: 400 },
                        },
                    });
                },
            );
            const { result, candidate } = await withModelFallback(
                [primary, ...TEXT_SERVICES[primary].fallbacks].map((id) => ({
                    id,
                    definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                })),
                ({ id }) =>
                    generateTextPortkey([{ role: "user", content: "Hello" }], {
                        model: id,
                        ...options,
                    }),
            );
            expect(sent).toEqual([
                [upstreams[0], effort],
                [upstreams[1], fallbackEffort],
            ]);
            const billing = calculateUsageBilling({
                model: primary,
                usage: openaiUsageToUsage(
                    result.usage as Parameters<typeof openaiUsageToUsage>[0],
                ),
                servedBy: candidate.definition,
                quotedBy: TEXT_SERVICES[primary],
            });
            // 600 input at $0.07, 400 cached at $0.003, 1000 output at $0.281.
            expect(billing.cost.totalCost).toBeCloseTo(0.0003242, 12);
            expect(billing.price.totalPrice).toBeCloseTo(0.0003242, 12);
        },
    );

    it("keeps Muse Spark Open on Fireworks Standard", async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({
                choices: [
                    {
                        message: { role: "assistant", content: "Hello" },
                        finish_reason: "stop",
                    },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 1 },
            });
        });

        await generateTextPortkey([{ role: "user", content: "Hello" }], {
            model: "meta/muse-spark-open",
            service_tier: "priority",
        });

        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({
            model: "accounts/fireworks/models/muse-spark-open",
            service_tier: "default",
        });
    });

    it.each([0, 1, 2])(
        "uses the GLM 5.3 chain with %i failed providers",
        async (failures) => {
            const primary = "z-ai/glm-5.3" as const;
            const ids = [primary, ...TEXT_SERVICES[primary].fallbacks];
            const upstreams = ["b10-glm-5.3-pilot", "FW-GLM-5.3"];
            const attempts: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (_input, init) => {
                    attempts.push(
                        String(
                            new Headers(init?.headers).get(
                                "x-portkey-azure-deployment-id",
                            ),
                        ),
                    );
                    if (attempts.length <= failures) {
                        return Response.json(
                            { error: { message: "Capacity exhausted" } },
                            { status: 503 },
                        );
                    }
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: "Hello",
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 1,
                            total_tokens: 11,
                        },
                    });
                },
            );
            const run = withModelFallback(
                ids.map((id) => ({
                    id,
                    definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                })),
                ({ id }) =>
                    generateTextPortkey([{ role: "user", content: "Hello" }], {
                        model: id,
                        max_tokens: 128,
                    }),
            );
            if (failures === ids.length) {
                await expect(run).rejects.toThrow();
            } else {
                expect((await run).candidate.id).toBe(ids[failures]);
            }
            expect(attempts).toEqual(
                upstreams.slice(0, Math.min(failures + 1, ids.length)),
            );
        },
    );

    it.each([
        { status: 429, failures: 1 },
        { status: 503, failures: 1 },
    ])(
        "rescues Scout upstream $status after $failures failures at the primary price",
        async ({ status, failures }) => {
            syncTextEnvironment({
                ...env,
                AI_GATEWAY_API_KEY: "test-vercel-key",
            });
            const primary = "meta/llama-4-scout" as const;
            const fallback = TEXT_SERVICES[primary].fallbacks[failures - 1];
            const expectedRoutes = ["vercel-deepinfra", "deepinfra-priority"];
            const routes: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const body = JSON.parse(String(init?.body));
                    if (
                        String(input) ===
                        "https://api.deepinfra.com/v1/openai/chat/completions"
                    ) {
                        expect(body.model).toBe(
                            "meta-llama/Llama-4-Scout-17B-16E-Instruct",
                        );
                        expect(body.service_tier).toBe("priority");
                        expect(body.provider).toBeUndefined();
                        const route = "deepinfra-priority";
                        routes.push(route);
                        expect(route).toBe(expectedRoutes[routes.length - 1]);
                    } else {
                        expect(String(input)).toBe(
                            "https://ai-gateway.vercel.sh/v1/chat/completions",
                        );
                        expect(body.model).toBe("meta/llama-4-scout");
                        expect(body.providerOptions).toEqual({
                            gateway: { only: ["deepinfra"] },
                        });
                        expect(
                            new Headers(init?.headers).get("Authorization"),
                        ).toBe("Bearer test-vercel-key");
                        routes.push("vercel-deepinfra");
                    }
                    if (routes.length <= failures) {
                        return Response.json(
                            { error: { message: "Capacity exhausted" } },
                            { status },
                        );
                    }
                    expect(body.max_tokens).toBe(128);
                    return Response.json({
                        model: "meta-llama/llama-4-scout",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "Red." },
                                finish_reason: "stop",
                            },
                        ],
                        // Images are included in provider prompt_tokens.
                        usage: {
                            prompt_tokens: 167,
                            completion_tokens: 3,
                            total_tokens: 170,
                        },
                    });
                },
            );
            const { result, candidate, index } = await withModelFallback(
                [primary, ...TEXT_SERVICES[primary].fallbacks].map((id) => ({
                    id,
                    definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                })),
                ({ id }) =>
                    generateTextPortkey(
                        [{ role: "user", content: "Name the color." }],
                        { model: id, max_tokens: 128 },
                    ),
            );
            expect(routes).toEqual(expectedRoutes.slice(0, failures + 1));
            expect(candidate.id).toBe(fallback);
            expect(index).toBe(failures);
            expect(result.choices?.[0]?.message?.content).toBe("Red.");
            const billing = calculateUsageBilling({
                model: primary,
                usage: openaiUsageToUsage(
                    result.usage as Parameters<typeof openaiUsageToUsage>[0],
                ),
                servedBy: candidate.definition,
                quotedBy: TEXT_SERVICES[primary],
            });
            expect(billing.cost.totalCost).toBeCloseTo(
                (167 * 0.15 + 3 * 0.45) / 1_000_000,
                12,
            );
            // Customer charges use the ledger's eight-decimal precision.
            expect(billing.price.totalPrice).toBe(0.0000176);
        },
    );

    it("preserves Azure Grok image and additive reasoning accounting", async () => {
        const hosts: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = new URL(String(input));
                hosts.push(url.hostname);
                expect(JSON.parse(String(init?.body)).model).toBe("grok-4.6");
                expect(new Headers(init?.headers).has("api-key")).toBe(true);
                return Response.json({
                    model: "grok-4.6",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "Example" },
                            finish_reason: "stop",
                        },
                    ],
                    // Observed Sweden usage: reasoning is additive to completion_tokens.
                    usage: {
                        prompt_tokens: 91,
                        completion_tokens: 22,
                        total_tokens: 353,
                        prompt_tokens_details: {
                            text_tokens: 15,
                            image_tokens: 76,
                        },
                        completion_tokens_details: { reasoning_tokens: 240 },
                    },
                });
            },
        );
        const result = await generateTextPortkey(
            [{ role: "user", content: "Read the image." }],
            { model: "x-ai/grok-4.6" },
        );
        expect(hosts).toEqual([
            "myceli-prod-eastus.cognitiveservices.azure.com",
        ]);
        const usage = openaiUsageToUsage(
            result.usage as Parameters<typeof openaiUsageToUsage>[0],
        );
        expect(usage).toMatchObject({
            promptTextTokens: 15,
            promptImageTokens: 76,
            completionTextTokens: 22,
            completionReasoningTokens: 240,
        });
        const billing = calculateUsageBilling({
            model: "x-ai/grok-4.6",
            usage,
            servedBy: TEXT_SERVICES["x-ai/grok-4.6"],
            quotedBy: TEXT_SERVICES["x-ai/grok-4.6"],
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.001754, 12);
        expect(billing.price.totalPrice).toBe(0.0013155);
    });

    it("falls back from Azure Grok to signed global AWS Chat at the primary price", async () => {
        syncTextEnvironment({
            ...env,
            AWS_ACCESS_KEY_ID: "test-access-key",
            AWS_SECRET_ACCESS_KEY: "test-secret-key",
        });
        const hosts: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = new URL(String(input));
                hosts.push(url.hostname);
                const body = JSON.parse(String(init?.body));
                if (
                    url.hostname !== "bedrock-runtime.us-east-1.amazonaws.com"
                ) {
                    expect(body.model).toBe("grok-4.6");
                    return Response.json(
                        { error: { message: "Capacity exhausted" } },
                        { status: 429 },
                    );
                }
                const headers = new Headers(init?.headers);
                expect(headers.has("api-key")).toBe(false);
                expect(headers.has("x-portkey-provider")).toBe(false);
                expect(headers.get("authorization")).toMatch(
                    /^AWS4-HMAC-SHA256 Credential=test-access-key\//,
                );
                expect(body.model).toBe("global.xai.grok-4.6");
                expect(body.service_tier).toBe("default");
                expect(url.pathname).toBe("/openai/v1/chat/completions");
                return Response.json({
                    model: "grok-4.6",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "Paris" },
                            finish_reason: "stop",
                        },
                    ],
                    // AWS includes reasoning in completion_tokens.
                    usage: {
                        prompt_tokens: 648,
                        completion_tokens: 128,
                        total_tokens: 776,
                        prompt_tokens_details: {
                            text_tokens: 648,
                            image_tokens: 0,
                            cached_tokens: 512,
                        },
                        completion_tokens_details: { reasoning_tokens: 127 },
                    },
                });
            },
        );
        const { result, index } = await withModelFallback(
            ["x-ai/grok-4.6", ...TEXT_SERVICES["x-ai/grok-4.6"].fallbacks].map(
                (id) => ({
                    id,
                    definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                }),
            ),
            ({ id }) =>
                generateTextPortkey([{ role: "user", content: "Capital?" }], {
                    model: id,
                }),
        );
        expect(index).toBe(1);
        expect(hosts).toEqual([
            "myceli-prod-eastus.cognitiveservices.azure.com",
            "bedrock-runtime.us-east-1.amazonaws.com",
        ]);
        const billing = calculateUsageBilling({
            model: "x-ai/grok-4.6",
            usage: openaiUsageToUsage(
                result.usage as Parameters<typeof openaiUsageToUsage>[0],
            ),
            servedBy: TEXT_SERVICES["x-ai/grok-4.6:aws"],
            quotedBy: TEXT_SERVICES["x-ai/grok-4.6"],
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.001296, 12);
        expect(billing.price.totalPrice).toBe(0.000972);
    });

    it("routes Gemini through direct Vertex via Portkey", async () => {
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-google-token",
        );
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const portkeyFetcher = vi.fn(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                expect(String(input)).toBe(
                    "https://portkey.test/v1/chat/completions",
                );
                const headers = new Headers(init?.headers);
                expect(headers.get("x-portkey-provider")).toBe("vertex-ai");
                expect(headers.get("x-portkey-vertex-region")).toBe("global");
                expect(headers.get("x-portkey-vertex-model-id")).toBe(
                    "gemini-3.5-flash-lite",
                );
                expect(headers.get("Authorization")).toBe(
                    "Bearer test-google-token",
                );
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "gemini-3.5-flash-lite",
                });
                return Response.json({
                    id: "generation-1",
                    model: "gemini-3.5-flash-lite",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 5,
                        completion_tokens: 1,
                        total_tokens: 6,
                    },
                });
            },
        );

        const completion = await generateTextPortkey(
            [{ role: "user", content: "hello" }],
            {
                model: "google/gemini-3.5-flash-lite",
                portkeyGatewayUrl: "https://portkey.test",
            },
            portkeyFetcher,
        );

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(portkeyFetcher).toHaveBeenCalledOnce();
        expect(completion).toMatchObject({
            id: "generation-1",
            choices: [{ message: { content: "ok" } }],
            usage: {
                prompt_tokens: 5,
                completion_tokens: 1,
                total_tokens: 6,
            },
        });
    });

    it("sends Gemini tool-call signatures only to Vertex", async () => {
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-google-token",
        );
        const bodies: Record<string, unknown>[] = [];
        const portkeyFetcher = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                bodies.push(JSON.parse(String(init?.body)));
                return Response.json({
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 5,
                        completion_tokens: 1,
                        total_tokens: 6,
                    },
                });
            },
        );
        const signedCall = {
            id: "call_1",
            type: "function",
            function: {
                name: "read_file",
                arguments: "{}",
                thought_signature: "sig",
            },
        };
        const messages = [
            { role: "user", content: "hello" },
            { role: "assistant", content: null, tool_calls: [signedCall] },
            { role: "tool", tool_call_id: "call_1", content: "ok" },
        ];

        for (const model of [
            "google/gemini-3.5-flash-lite",
            "minimax/minimax-m3",
        ]) {
            await generateTextPortkey(
                messages,
                { model, portkeyGatewayUrl: "https://portkey.test" },
                portkeyFetcher,
            );
        }

        const [vertex, fireworks] = bodies.map(
            (body) => (body.messages as ChatMessage[])[1].tool_calls,
        );
        expect(vertex).toEqual([signedCall]);
        expect(fireworks).toEqual([
            {
                id: "call_1",
                type: "function",
                function: { name: "read_file", arguments: "{}" },
            },
        ]);
    });

    it("replays signed Claude thinking only to Claude", async () => {
        const bodies: Record<string, unknown>[] = [];
        const portkeyFetcher = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                bodies.push(JSON.parse(String(init?.body)));
                return Response.json({
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 5,
                        completion_tokens: 1,
                        total_tokens: 6,
                    },
                });
            },
        );
        const thinking = [
            { type: "thinking", thinking: "A plan", signature: "sig" },
            { type: "redacted_thinking", data: "opaque" },
        ];
        const text = { type: "text", text: "Reading it." };
        const toolCall = {
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: "{}" },
        };
        const messages = [
            { role: "user", content: "hello" },
            { role: "assistant", content: [...thinking, text] },
            { role: "user", content: "go on" },
            { role: "assistant", content: thinking, tool_calls: [toolCall] },
            { role: "tool", tool_call_id: "call_1", content: "ok" },
        ];
        const history = async (model: string) => {
            await generateTextPortkey(
                messages,
                { model, portkeyGatewayUrl: "https://portkey.test" },
                portkeyFetcher,
            );
            const sent = bodies.at(-1)?.messages as ChatMessage[];
            return [sent[1].content, sent[3].content];
        };

        expect(await history("minimax/minimax-m3")).toEqual([[text], null]);
        expect(await history("anthropic/claude-haiku-4.5:aws")).toEqual([
            [...thinking, text],
            thinking,
        ]);
    });

    it("drops echoed reasoning only for providers that reject it", async () => {
        const bodies: Record<string, unknown>[] = [];
        const respond = async (
            _input: RequestInfo | URL,
            init?: RequestInit,
        ) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 5,
                    completion_tokens: 1,
                    total_tokens: 6,
                },
            });
        };
        const portkeyFetcher = vi.fn(respond);
        // Mistral Small 4 calls Mistral directly, without the Portkey fetcher.
        vi.spyOn(globalThis, "fetch").mockImplementation(respond);
        const toolCall = {
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: "{}" },
        };
        const reasoning = {
            reasoning: "thinking",
            reasoning_content: "thinking",
            reasoning_details: [{ type: "reasoning.text", text: "thinking" }],
        };
        const messages = [
            { role: "user", content: "hello" },
            {
                role: "assistant",
                content: null,
                tool_calls: [toolCall],
                ...reasoning,
            },
            { role: "tool", tool_call_id: "call_1", content: "ok" },
        ];

        for (const model of [
            "mistralai/mistral-small-4",
            "mistralai/mistral-large-3",
            "inferenceport-ai/lightning-text-v2",
            "minimax/minimax-m3",
            "mistralai/mistral-large-4",
        ]) {
            await generateTextPortkey(
                messages,
                { model, portkeyGatewayUrl: "https://portkey.test" },
                portkeyFetcher,
            );
        }

        const [mistral, azureMistral, inferencePort, fireworks, mistralLarge4] =
            bodies.map((body) => (body.messages as ChatMessage[])[1]);
        const withoutReasoning = {
            role: "assistant",
            content: null,
            tool_calls: [toolCall],
        };
        const thinkingChunk = {
            ...withoutReasoning,
            content: [
                {
                    type: "thinking",
                    thinking: [{ type: "text", text: "thinking" }],
                },
            ],
        };
        // Mistral Small 4 rejects reasoning history too, and its own reasoning
        // model gets thinking back as a chunk.
        expect(mistral).toEqual(thinkingChunk);
        expect(azureMistral).toEqual(withoutReasoning);
        expect(inferencePort).toEqual(withoutReasoning);
        expect(fireworks).toEqual({ ...withoutReasoning, ...reasoning });
        expect(mistralLarge4).toEqual(withoutReasoning);
    });

    it.each([
        {
            model: "z-ai/glm-5.3-flash",
            caller: { service_tier: "priority" },
            sent: { service_tier: undefined },
        },
        {
            model: "google/gemini-2.5-flash-lite",
            caller: {
                providerOptions: { gateway: { serviceTier: "priority" } },
            },
            sent: {
                providerOptions: { gateway: { only: ["vertex", "google"] } },
            },
        },
        {
            // A tier the route sets on purpose is still sent.
            model: "meta/llama-4-scout:deepinfra:priority",
            caller: { service_tier: "flex" },
            sent: { service_tier: "priority" },
        },
        {
            // OpenRouter's provider pin keeps zero data retention.
            model: "x-ai/grok-4.20:openrouter:xai-zdr",
            caller: {
                modelConfig: {
                    provider: "openai",
                    model: "caller/model",
                    directEndpoint: "https://example.com/v1/chat/completions",
                },
                provider: { only: ["xai"] },
                models: ["anthropic/claude-opus-4.7"],
                preset: "@preset/fallbacks",
                plugins: [{ id: "web" }],
            },
            sent: {
                model: "x-ai/grok-4.20",
                provider: { only: ["xai/zdr"], allow_fallbacks: false },
                models: undefined,
                preset: undefined,
                plugins: undefined,
            },
        },
        {
            // The route's own transform still adds its web plugin.
            model: "google/gemini-2.5-flash-lite:search",
            caller: { plugins: [{ id: "file-parser" }] },
            sent: { plugins: [{ id: "web", engine: "exa", max_results: 5 }] },
        },
    ])(
        "sends $model only the route's processing tier, routing and plugins",
        async ({ model, caller, sent }) => {
            syncTextEnvironment({
                ...env,
                AI_GATEWAY_API_KEY: "test-vercel-key",
                DEEPINFRA_API_KEY: "test-deepinfra-key",
                FIREWORKS_NEO_API_KEY: "test-fireworks-key",
            });
            let body: Record<string, unknown> = {};
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (_input, init) => {
                    body = JSON.parse(String(init?.body));
                    return Response.json({
                        choices: [
                            {
                                message: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                            },
                        ],
                        usage: {
                            prompt_tokens: 5,
                            completion_tokens: 1,
                            total_tokens: 6,
                        },
                    });
                },
            );
            const { messages, ...options } = getChatRequestData(
                CreateChatCompletionRequestSchema.parse({
                    model,
                    messages: [{ role: "user", content: "Hi" }],
                    ...caller,
                }),
            );
            await generateTextPortkey(messages, options);
            for (const [key, value] of Object.entries(sent)) {
                expect(body[key]).toEqual(value);
            }
        },
    );

    it("falls back from Vercel to the proven OpenRouter AI Studio route", async () => {
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-google-token",
        );
        const primary = "google/gemini-2.5-flash-lite" as const;
        const fallback =
            "google/gemini-2.5-flash-lite:openrouter:ai-studio" as const;
        const portkeyFetcher = vi.fn(async () =>
            Response.json(
                { error: { message: "Vercel unavailable" } },
                { status: 503 },
            ),
        );
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    if (
                        String(input) ===
                        "https://ai-gateway.vercel.sh/v1/chat/completions"
                    ) {
                        expect(JSON.parse(String(init?.body))).toMatchObject({
                            model: "google/gemini-2.5-flash-lite",
                            providerOptions: { gateway: { only: ["google"] } },
                        });
                        return Response.json(
                            { error: { message: "Vercel unavailable" } },
                            { status: 503 },
                        );
                    }
                    expect(String(input)).toBe(
                        "https://openrouter.ai/api/v1/chat/completions",
                    );
                    expect(JSON.parse(String(init?.body))).toMatchObject({
                        model: "google/gemini-2.5-flash-lite",
                        provider: {
                            only: ["google-ai-studio"],
                            allow_fallbacks: false,
                        },
                    });
                    return Response.json({
                        id: "generation-fallback",
                        model: "google/gemini-2.5-flash-lite",
                        provider: "Google",
                        service_tier: null,
                        system_fingerprint: "fp_test",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                                native_finish_reason: "STOP",
                            },
                        ],
                        usage: {
                            prompt_tokens: 5,
                            completion_tokens: 1,
                            total_tokens: 6,
                            cost: 0.0000009,
                            is_byok: false,
                            prompt_tokens_details: {
                                cached_tokens: 0,
                                cache_write_tokens: 0,
                                audio_tokens: 0,
                                video_tokens: 0,
                            },
                            cost_details: {
                                upstream_inference_cost: 0.0000009,
                                upstream_inference_prompt_cost: 0.0000005,
                                upstream_inference_completions_cost: 0.0000004,
                            },
                            completion_tokens_details: {
                                reasoning_tokens: 0,
                                image_tokens: 0,
                                audio_tokens: 0,
                            },
                        },
                    });
                },
            );

        const { result, candidate, index } = await withModelFallback(
            [primary, ...TEXT_SERVICES[primary].fallbacks].map((id) => ({
                id,
                definition: TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
            })),
            ({ id }) =>
                generateTextPortkey(
                    [{ role: "user", content: "hello" }],
                    {
                        model: id,
                        portkeyGatewayUrl: "https://portkey.test",
                    },
                    portkeyFetcher,
                ),
        );

        expect(portkeyFetcher).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(candidate.id).toBe(fallback);
        expect(index).toBe(1);
        expect(result).toMatchObject({
            id: "generation-fallback",
            provider: "Google",
            service_tier: null,
            system_fingerprint: "fp_test",
            choices: [
                {
                    message: { content: "ok" },
                    native_finish_reason: "STOP",
                },
            ],
            usage: {
                cost: 0.0000009,
                is_byok: false,
                prompt_tokens_details: {
                    cached_tokens: 0,
                    cache_write_tokens: 0,
                    audio_tokens: 0,
                    video_tokens: 0,
                },
                cost_details: {
                    upstream_inference_cost: 0.0000009,
                    upstream_inference_prompt_cost: 0.0000005,
                    upstream_inference_completions_cost: 0.0000004,
                },
                completion_tokens_details: {
                    reasoning_tokens: 0,
                    image_tokens: 0,
                    audio_tokens: 0,
                },
            },
        });
    });

    it("passes OpenRouter fallback streams through unchanged", async () => {
        const upstream =
            'data: {"id":"generation-2","provider":"Google","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
            'data: {"id":"generation-2","provider":"Google","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1,"total_tokens":6,"cost":9e-7}}\n\n' +
            "data: [DONE]\n\n";
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    expect(String(input)).toBe(
                        "https://openrouter.ai/api/v1/chat/completions",
                    );
                    expect(JSON.parse(String(init?.body))).toMatchObject({
                        model: "google/gemini-2.5-flash-lite",
                        stream: true,
                        stream_options: { include_usage: true },
                    });
                    return new Response(upstream, {
                        headers: { "Content-Type": "text/event-stream" },
                    });
                },
            );
        const portkeyFetcher = vi.fn();

        const completion = await generateTextPortkey(
            [{ role: "user", content: "hello" }],
            {
                model: "google/gemini-2.5-flash-lite:openrouter:ai-studio",
                stream: true,
            },
            portkeyFetcher,
        );

        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(portkeyFetcher).not.toHaveBeenCalled();
        expect(completion.stream).toBe(true);
        expect(await new Response(completion.responseStream).text()).toBe(
            upstream,
        );
    });

    it.each([undefined, false, true])(
        "sets the request deadline and preserves explicit parallel_tool_calls (%s)",
        async (parallel_tool_calls) => {
            const fetcher = vi.fn(
                async (_input: RequestInfo | URL, init?: RequestInit) => {
                    const headers = new Headers(init?.headers);
                    expect(headers.get("x-portkey-request-timeout")).toBe(
                        "290000",
                    );
                    expect(
                        headers.get("x-portkey-strict-open-ai-compliance"),
                    ).toBe("false");
                    const body = JSON.parse(String(init?.body));
                    expect(body.parallel_tool_calls).toBe(parallel_tool_calls);
                    if (parallel_tool_calls === undefined) {
                        expect(body).not.toHaveProperty("parallel_tool_calls");
                    }

                    return Response.json({
                        model: "provider-model",
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                            },
                        ],
                    });
                },
            );

            const completion = await generateTextPortkey(
                [{ role: "user", content: "hello" }],
                {
                    model: "provider-model",
                    modelConfig: {
                        provider: "openai",
                        model: "provider-model",
                    },
                    parallel_tool_calls,
                    portkeyGatewayUrl: "https://portkey.test",
                },
                fetcher,
            );

            expect(fetcher).toHaveBeenCalledOnce();
            expect(completion.choices?.[0]?.message?.content).toBe("ok");
        },
    );

    it("preserves numeric options through the provider pipeline", async () => {
        const fetcher = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "provider-model",
                    stream: false,
                    temperature: 4,
                    top_p: -1,
                    presence_penalty: 3,
                    frequency_penalty: -3,
                    seed: 4.9,
                    response_format: { type: "json_object" },
                });
                return Response.json({
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                });
            },
        );

        await generateTextPortkey(
            [{ role: "user", content: "hello" }],
            {
                model: "provider-model",
                modelConfig: {
                    provider: "openai",
                    model: "provider-model",
                },
                portkeyGatewayUrl: "https://portkey.test",
                temperature: 4,
                top_p: -1,
                presence_penalty: 3,
                frequency_penalty: -3,
                seed: 4.9,
                jsonMode: true,
            },
            fetcher,
        );

        expect(fetcher).toHaveBeenCalledOnce();
    });

    it("does not forward the GET voice shortcut to providers", async () => {
        const fetcher = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                expect(JSON.parse(String(init?.body))).not.toHaveProperty(
                    "voice",
                );
                return Response.json({
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                });
            },
        );

        await generateTextPortkey(
            [{ role: "user", content: "hello" }],
            {
                model: "provider-model",
                modelConfig: { provider: "openai", model: "provider-model" },
                portkeyGatewayUrl: "https://portkey.test",
                voice: "nova",
            },
            fetcher,
        );

        expect(fetcher).toHaveBeenCalledOnce();
    });

    it.each([
        [402, "Agent request rejected", undefined],
        [429, "Rate limit reached on requests per min", undefined],
        [422, "Invalid input", undefined],
        [422, "Content flagged", "content_policy_violation"],
    ] as const)(
        "preserves managed agent HTTP %i through Chat for %s",
        async (status, message, errorCode) => {
            const responsesFetcher = vi.fn(async () =>
                Response.json(
                    { error: { message, code: "agent_error" } },
                    { status },
                ),
            );
            const error = await generateTextPortkey(
                [{ role: "user", content: "hello" }],
                {
                    model: "community-responses-model",
                    modelConfig: azureModelConfig,
                    responsesFetcher,
                },
                vi.fn(),
            ).catch((error) => error);
            expect(error).toMatchObject({ status, upstreamStatus: status });
            expect(error.errorCode).toBe(errorCode);
            expect(responsesFetcher).toHaveBeenCalledOnce();
        },
    );

    it("still rejects stop for a Responses-backed model", async () => {
        const portkeyFetcher = vi.fn();
        const responsesFetcher = vi.spyOn(globalThis, "fetch");

        let error: unknown;
        try {
            await generateTextPortkey(
                [{ role: "user", content: "hello" }],
                {
                    // A model outside the catalog has no transform that could
                    // drop `stop`, so the adapter's own guard still applies.
                    model: "community-responses-model",
                    stop: ["END"],
                    modelConfig: azureModelConfig,
                },
                portkeyFetcher,
            );
        } catch (thrown) {
            error = thrown;
        }
        expect(error).toMatchObject({
            status: 400,
            errorCode: "unsupported_parameter",
        });

        expect(portkeyFetcher).not.toHaveBeenCalled();
        expect(responsesFetcher).not.toHaveBeenCalled();
    });

    it.each(["openai/gpt-5.6-luna", "gpt-5.6-luna"])(
        "strips sampling and stop before routing %s through Responses",
        async (model) => {
            const portkeyFetcher = vi.fn();
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockImplementationOnce(async (input, init) => {
                    expect(String(input)).toBe(
                        "https://myceli-prod-eastus.openai.azure.com/openai/v1/responses",
                    );
                    const body = JSON.parse(String(init?.body));
                    expect(body).toMatchObject({
                        model: "gpt-5.6-luna",
                        max_output_tokens: 128,
                    });
                    for (const key of [
                        "temperature",
                        "top_p",
                        "seed",
                        "repetition_penalty",
                        "stop",
                        "max_tokens",
                        "max_completion_tokens",
                    ]) {
                        expect(body).not.toHaveProperty(key);
                    }
                    return Response.json({
                        id: "resp_1",
                        object: "response",
                        model: "gpt-5.6-luna",
                        status: "completed",
                        output: [
                            {
                                type: "message",
                                content: [{ type: "output_text", text: "ok" }],
                            },
                        ],
                        usage: {
                            input_tokens: 1,
                            output_tokens: 1,
                            total_tokens: 2,
                        },
                    });
                });

            const completion = await generateTextPortkey(
                [{ role: "user", content: "hello" }],
                {
                    model,
                    temperature: 0.7,
                    top_p: 0.9,
                    seed: 42,
                    repetition_penalty: 1.1,
                    max_tokens: 128,
                    stop: ["END"],
                    modelConfig: azureModelConfig,
                },
                portkeyFetcher,
            );

            expect(fetchSpy).toHaveBeenCalledOnce();
            expect(portkeyFetcher).not.toHaveBeenCalled();
            expect(completion.choices?.[0]?.message?.content).toBe("ok");
        },
    );
});
