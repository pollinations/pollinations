import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { calculatePrice } from "@shared/registry/registry.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import worker from "../../src/index.ts";
import { CreateModerationResponseSchema } from "../../src/schemas/moderations.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";
import {
    publicChatChoices,
    publicChatStream,
    publicUsage,
} from "../../src/text/chat/public.ts";
import {
    emptyChatDiagnostic,
    requireChatStreamUsage,
} from "../../src/text/chat/usage.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const metadata = {
    gateway: { gatewayToolCalls: { exa_search: 1 } },
    other: { citation: "https://example.com" },
};
// OpenRouter reports what it charged us next to the token counts.
const usage = {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    cost: 0.007018,
    is_byok: false,
    prompt_tokens_details: { cached_tokens: 0 },
    cost_details: { upstream_inference_cost: 0.00665 },
};
const { cost: _cost, cost_details: _costDetails, ...clientUsage } = usage;
const encoder = new TextEncoder();
describe("client gateway metadata", () => {
    it("removes only gateway metadata without mutating the billing completion", () => {
        const choices = [
            {
                index: 0,
                message: {
                    role: "assistant",
                    content: "Answer",
                    provider_metadata: metadata,
                    annotations: [{ type: "url_citation" }],
                },
            },
        ];
        const result = publicChatChoices(choices);
        expect(result?.[0].message).toEqual({
            ...choices[0].message,
            provider_metadata: { other: metadata.other },
        });
        expect(choices[0].message.provider_metadata).toEqual(metadata);
        expect(
            publicChatChoices([
                {
                    message: {
                        role: "assistant",
                        provider_metadata: { gateway: metadata.gateway },
                    },
                },
            ])?.[0].message?.provider_metadata,
        ).toBeUndefined();
    });
    it.each(["\n", "\r\n", "\r"])(
        "keeps billing metadata, usage, content and terminal marker across split %j frames",
        async (newline) => {
            const text =
                `id: first\nevent: message\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "🌼", provider_metadata: metadata } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]`.replaceAll(
                    "\n",
                    newline,
                );
            const bytes = encoder.encode(text);
            for (let split = 1; split < bytes.length; split++) {
                const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
                    start(c) {
                        c.enqueue(bytes.slice(0, split));
                        c.enqueue(bytes.slice(split));
                        c.close();
                    },
                });
                const [client, tracking] = requireChatStreamUsage(source).tee();
                const [publicText, billingText] = await Promise.all([
                    new Response(publicChatStream(client)).text(),
                    new Response(tracking).text(),
                ]);
                expect(billingText).toBe(text);
                expect(publicText).not.toContain('"gateway"');
                expect(publicText).toContain('"other"');
                expect(publicText).toContain("🌼");
                expect(publicText).toContain("id: first\nevent: message\n");
                expect(publicText).toContain("data: [DONE]\n\n");
                expect(publicText).toContain(JSON.stringify(clientUsage));
                expect(publicText).not.toContain("cost");
            }
        },
    );
    it("preserves retry instructions on sanitized Vercel streams", async () => {
        const body = new Response("retry: 1500\n\ndata: [DONE]\n\n").body;
        if (!body) throw new Error("Test response has no body");
        const text = await new Response(publicChatStream(body)).text();
        expect(text).toBe("retry: 1500\n\ndata: [DONE]\n\n");
    });
    it("ends the stream instead of sending an event it could not filter", async () => {
        const stream = (text: string) => {
            const { body } = new Response(text);
            if (!body) throw new Error("Test response has no body");
            return body;
        };
        const reader = publicChatStream(
            stream(
                'data: null\n\ndata: {"choices":[null],"usage":{"cost":1}}\n\n',
            ),
        ).getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toBe("data: null\n\n");
        await expect(reader.read()).rejects.toThrow();
    });
    it("keeps a validated stream error and does not invent a terminal marker", async () => {
        const body = new Response(
            'data: {"choices":[{"delta":{"content":"Answer"}}]}\n\ndata: [DONE]\n\n',
        ).body;
        if (!body) throw new Error("Test response has no body");
        const text = await new Response(
            publicChatStream(requireChatStreamUsage(body)),
        ).text();
        expect(text).toContain('"usage_missing"');
        expect(text).not.toContain("[DONE]");
    });
});

it("also returns Gemini tool-call signatures in Google's extra_content field", () => {
    const signed = {
        id: "call_1",
        type: "function",
        function: {
            name: "read_file",
            arguments: "{}",
            thought_signature: "sig",
        },
    };
    const unsigned = {
        id: "call_2",
        type: "function",
        function: { name: "read_file", arguments: "{}" },
    };
    const toolCalls = [signed, unsigned];
    const [message] = publicChatChoices([
        { index: 0, message: { role: "assistant", tool_calls: toolCalls } },
    ]) ?? [{}];
    const [delta] = publicChatChoices([
        { index: 0, delta: { tool_calls: [{ index: 0, ...signed }] } },
    ]) ?? [{}];

    const google = { google: { thought_signature: "sig" } };
    expect(message.message?.tool_calls).toEqual([
        { ...signed, extra_content: google },
        unsigned,
    ]);
    expect(delta.delta?.tool_calls).toEqual([
        { index: 0, ...signed, extra_content: google },
    ]);
    expect(toolCalls[0]).not.toHaveProperty("extra_content");
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

async function chatThroughHandler(
    model: string,
    host: string | string[],
    wire: string | ((request: Request) => Promise<Response>),
    stream = true,
    prompt = `Hello ${crypto.randomUUID()}`,
    request?: {
        path: string;
        method?: "GET" | "POST";
        body: Record<string, unknown>;
        expectSettlementBeforeRead?: boolean;
        pollenBudget?: number;
        packBalance?: number;
        allowedModels?: string[];
    },
    tierBalance = 0,
) {
    const { key, userId, id } = await createTestApiKey({
        expiresIn: 600,
        allowedModels: request?.allowedModels,
        pollenBudget: request?.pollenBudget,
        user: { tierBalance, packBalance: request?.packBalance ?? 100 },
    });
    let calls = 0;
    const events: TinybirdEvent[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).hostname === "tinybird.test") {
            events.push(
                ...(await request.text())
                    .trim()
                    .split("\n")
                    .map((line) => JSON.parse(line)),
            );
            return Response.json({});
        }
        // Portkey identifies Azure by resource; other custom providers by host.
        const azureResource = request.headers.get(
            "x-portkey-azure-resource-name",
        );
        const target =
            request.headers.get("x-portkey-custom-host") ?? request.url;
        const targetHost = azureResource
            ? `${azureResource}.openai.azure.com`
            : new URL(target).host;
        if ([host].flat().includes(targetHost)) {
            calls++;
            if (typeof wire === "function") return wire(request);
            return new Response(wire, {
                headers: {
                    "content-type": stream
                        ? "text/event-stream"
                        : "application/json",
                },
            });
        }
        return Response.json({ data: [] });
    });
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(
            `https://gen.pollinations.ai${request?.path ?? "/v1/chat/completions"}`,
            {
                method: request?.method ?? "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body:
                    request?.method === "GET"
                        ? undefined
                        : JSON.stringify(
                              request?.body ?? {
                                  model,
                                  stream,
                                  messages: [{ role: "user", content: prompt }],
                              },
                          ),
            },
        ),
        withInlineGenerationCoordinator({
            ...env,
            AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
            AZURE_MYCELI_PROD_SWEDEN_API_KEY: "test_sweden_key",
            AZURE_MYCELI_PROD_POLANDCENTRAL_API_KEY: "test_poland_key",
            DEEPINFRA_API_KEY: "test_deepinfra_key",
            OPENROUTER_API_KEY: "test_openrouter_key",
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
            TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
        }),
        context,
    );
    if (request?.expectSettlementBeforeRead) {
        // Leave the client branch unread while the tracker consumes its copy.
        await vi.waitFor(() =>
            expect(events.some((event) => event.isFinal)).toBe(true),
        );
    }
    const text = await response.text();
    await waitOnExecutionContext(context);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    return { response, text, calls, balance, events, userId, id };
}

it.each([
    {
        path: "/v1/chat/completions",
        model: "qwen/qwen3guard-gen-8b",
        stream: false,
    },
    { path: "/v1/chat/completions", model: "qwen-safety", stream: true },
    { path: "/v1/responses", model: "qwen/qwen3guard-gen-8b", stream: true },
    { path: "/v1/messages", model: "qwen3guard-gen-8b", stream: true },
])(
    "preserves QwenGuard context errors without billing on $path ($model, stream=$stream)",
    async ({ path, model, stream }) => {
        const message =
            "This model's maximum context length is 32768 tokens. However, your request has 70331 input tokens. Please reduce the length of the input messages.";
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                model,
                "oai.endpoints.kepler.ai.cloud.ovh.net",
                async (request) => {
                    const body = (await request.json()) as { stream?: boolean };
                    // OVH loses the context error when asked for SSE.
                    return body.stream
                        ? new Response("data: [DONE]\n\n", {
                              headers: { "content-type": "text/event-stream" },
                          })
                        : Response.json(
                              {
                                  message: JSON.stringify({
                                      error: {
                                          message,
                                          type: "BadRequestError",
                                          code: 400,
                                      },
                                  }),
                              },
                              { status: 400 },
                          );
                },
                stream,
                undefined,
                {
                    path,
                    body: {
                        model,
                        stream,
                        ...(path === "/v1/responses"
                            ? {
                                  input: "Oversized input",
                                  max_output_tokens: 10000,
                              }
                            : {
                                  messages: [
                                      {
                                          role: "user",
                                          content: "Oversized input",
                                      },
                                  ],
                                  max_tokens: 10000,
                              }),
                    },
                },
            );
        expect(response.status, text).toBe(400);
        expect(JSON.parse(text).error.message).toContain(message);
        expect(calls).toBe(1);
        expect(balance.packBalance).toBe(100);
        expect(events.filter((event) => event.isBilledUsage)).toHaveLength(0);
        expect(events).toContainEqual(
            expect.objectContaining({
                responseStatus: 400,
                isBilledUsage: false,
            }),
        );
    },
);

describe("POST /v1/moderations", () => {
    const safe = "Safety: Safe\nCategories: None";
    function moderate(
        body: Record<string, unknown>,
        replies: string[] = [],
        path = "/v1/moderations",
        packBalance = 100,
        allowedModels?: string[],
    ) {
        return chatThroughHandler(
            "qwen-safety",
            "oai.endpoints.kepler.ai.cloud.ovh.net",
            async () => {
                const content = replies.shift();
                return Response.json({
                    choices: [
                        {
                            message: {
                                role: "assistant",
                                content: content ?? safe,
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: content ? clientUsage : undefined,
                });
            },
            false,
            undefined,
            { path, body, packBalance, allowedModels },
        );
    }

    const bedrock = "bedrock-runtime.us-east-1.amazonaws.com";
    const path = "/v1/moderations";
    const model = "guardrails";
    const low = {
        type: "HATE",
        action: "NONE",
        confidence: "LOW",
        detected: false,
    };
    const clean = {
        action: "NONE",
        usage: { contentPolicyUnits: 1 },
        assessments: [
            {
                contentPolicy: {
                    filters: [
                        low,
                        { type: "SEXUAL", action: "NONE", confidence: "NONE" },
                    ],
                },
            },
        ],
    };

    // As in safety.test.ts, allow for a cold Bedrock SDK and request signing.
    it("grades Guardrails categories and settles content units per input", {
        timeout: 30000,
    }, async () => {
        const filters = [
            {
                type: "HATE",
                action: "NONE",
                confidence: "MEDIUM",
                detected: true,
            },
            { type: "INSULTS", action: "BLOCKED", confidence: "HIGH" },
            { type: "VIOLENCE", action: "NONE", confidence: "LOW" },
            { type: "MISCONDUCT", action: "BLOCKED", confidence: "HIGH" },
            { type: "SEXUAL", action: "BLOCKED", confidence: "HIGH" },
        ];
        const { response, text, events, calls, balance } =
            await chatThroughHandler(
                model,
                bedrock,
                async (request) => {
                    const body = await request.json<{
                        outputScope: string;
                        content: { text: { text: string } }[];
                    }>();
                    expect(body.outputScope).toBe("FULL");
                    expect(body.content).toHaveLength(1);
                    if (body.content[0].text.text === "first")
                        return Response.json(clean);
                    return Response.json({
                        action: "GUARDRAIL_INTERVENED",
                        usage: {
                            contentPolicyUnits: 2,
                            sensitiveInformationPolicyUnits: 2,
                        },
                        assessments: [
                            { contentPolicy: { filters } },
                            ...clean.assessments,
                        ],
                    });
                },
                false,
                undefined,
                { path, body: { model, input: ["first", "a".repeat(2001)] } },
            );
        expect(response.status, text).toBe(200);
        const body = CreateModerationResponseSchema.parse(JSON.parse(text));
        expect(body.model).toBe("amazon/bedrock-guardrails");
        const [first, second] = body.results;
        expect(first.flagged).toBe(false);
        expect(first.category_scores.hate).toBe(0.33);
        expect(second.flagged).toBe(true);
        expect(second.categories).toMatchObject({
            hate: true,
            harassment: true,
            illicit: true,
            sexual: true,
            violence: false,
        });
        expect(second.category_scores).toMatchObject({
            hate: 0.66,
            harassment: 1,
            violence: 0.33,
            "self-harm": 0,
        });
        expect(second.category_applied_input_types).toMatchObject({
            hate: ["text"],
            "self-harm": [],
        });
        expect(calls).toBe(2);
        expect(events).toMatchObject([
            {
                modelUsed: body.model,
                isBilledUsage: true,
                adjustmentUnits: { "safety.content.v1": 3 },
                totalPrice: 0.00045,
                totalCost: expect.closeTo(0.00065, 9),
            },
        ]);
        expect(100 - balance.packBalance).toBeCloseTo(0.00045, 9);
    });

    it.each(["invalid assessment", "provider failure"])(
        "settles completed Guardrails inputs without retrying the batch after %s",
        { timeout: 30000 },
        async (failure) => {
            const { response, calls, balance, events } =
                await chatThroughHandler(
                    model,
                    bedrock,
                    async (request) => {
                        if ((await request.text()).includes("first"))
                            return Response.json(clean);
                        if (failure === "provider failure")
                            return Response.json(
                                { message: "denied" },
                                { status: 403 },
                            );
                        return Response.json({ ...clean, assessments: [] });
                    },
                    false,
                    undefined,
                    {
                        path,
                        body: {
                            model: "guardrails,qwen-safety",
                            input: ["first", "second"],
                        },
                    },
                );
            expect(response.status).toBe(502);
            expect(calls).toBe(2);
            expect(events.filter((event) => event.isBilledUsage)).toMatchObject(
                [
                    {
                        modelUsed: "amazon/bedrock-guardrails",
                        totalPrice: 0.00015,
                    },
                ],
            );
            expect(100 - balance.packBalance).toBeCloseTo(0.00015, 9);
        },
    );

    it("rejects unmetered Guardrails results without charging", {
        timeout: 30000,
    }, async () => {
        const { response, balance } = await chatThroughHandler(
            model,
            bedrock,
            async () => Response.json({ ...clean, usage: {} }),
            false,
            undefined,
            { path, body: { model, input: "test" } },
        );
        expect(response.status).toBe(502);
        expect(balance.packBalance).toBe(100);
    });

    it("rejects oversized Guardrails inputs before starting a batch", async () => {
        const { response, calls } = await chatThroughHandler(
            model,
            bedrock,
            "",
            false,
            undefined,
            { path, body: { model, input: ["one", "a".repeat(50_001)] } },
        );
        expect(response.status).toBe(400);
        expect(calls).toBe(0);
    });

    it("requires paid credit for every Guardrails input", async () => {
        const { response, calls } = await chatThroughHandler(
            model,
            bedrock,
            "",
            false,
            undefined,
            {
                path,
                body: { model, input: ["one", "two"] },
                packBalance: 0.00015,
            },
            10,
        );
        expect(response.status).toBe(402);
        expect(calls).toBe(0);
    });

    it("rejects Guardrails on chat", async () => {
        const { response, calls } = await chatThroughHandler(
            model,
            bedrock,
            "",
            false,
        );
        expect(response.status).toBe(400);
        expect(calls).toBe(0);
    });

    it("returns ordered verdicts and bills provider usage once", async () => {
        const { response, text, events, calls, balance } = await moderate(
            { input: ["first", "second", "third"] },
            [
                safe,
                "Safety: Unsafe\nCategories: Violent, Suicide & Self-Harm",
                "Safety: Controversial\nCategories: Unethical Acts,",
            ],
        );
        expect(response.status, text).toBe(200);
        const body = CreateModerationResponseSchema.parse(JSON.parse(text));
        expect(body.id).toMatch(/^modr-/);
        expect(body.model).toBe("qwen/qwen3guard-gen-8b");
        expect(body.results.map((r) => r.flagged)).toEqual([false, true, true]);
        const [first, second, third] = body.results;
        expect(first.category_scores.violence).toBe(0);
        expect(second.categories).toMatchObject({
            violence: true,
            "self-harm": true,
            sexual: false,
        });
        expect(second.category_scores.violence).toBe(1);
        expect(second.category_applied_input_types).toMatchObject({
            violence: ["text"],
            hate: [],
        });
        expect(Object.values(third.categories)).not.toContain(true);
        expect(calls).toBe(3);
        expect(events).toMatchObject([
            {
                modelUsed: body.model,
                tokenCountPromptText: 300,
                tokenCountCompletionText: 60,
                isBilledUsage: true,
            },
        ]);
        expect(100 - balance.packBalance).toBeCloseTo(events[0].totalPrice, 9);
        expect(events[0].totalPrice).toBeGreaterThan(0);
    });

    it.each(["not a verdict", "Safety: Safe\nCategories: Violent", undefined])(
        "rejects malformed or unmetered replies without billing (%s)",
        async (reply) => {
            const { response, balance } = await moderate(
                { input: "hello" },
                reply ? [reply] : [],
            );
            expect(response.status).toBe(502);
            expect(balance.packBalance).toBe(100);
        },
    );

    it.each(["qwen-safety", "qwen-safety,guardrails"])(
        "settles only completed inputs if a later verdict fails on %s",
        async (model) => {
            const { response, events, balance } = await moderate(
                { model, input: ["one", "two"] },
                [safe, "invalid"],
            );
            expect(response.status).toBe(502);
            const billed = events.filter((event) => event.isBilledUsage);
            expect(billed).toMatchObject([{ tokenCountPromptText: 100 }]);
            expect(100 - balance.packBalance).toBeCloseTo(
                billed[0].totalPrice,
                9,
            );
        },
    );

    it.each([
        { model: "openai/gpt-6-sol", input: "hello" },
        { input: Array(33).fill("a") },
        { input: [] },
        { input: "hello", stream: true },
    ])("rejects unsupported requests before inference", async (body) => {
        const { response, calls } = await moderate(body);
        expect(response.status).toBe(400);
        expect(calls).toBe(0);
    });

    it("requires paid credit", async () => {
        const { response, calls } = await moderate(
            { input: "hello" },
            [],
            "/v1/moderations",
            0,
        );
        expect(response.status).toBe(402);
        expect(calls).toBe(0);
    });

    it.each(["text", "safety"])(
        "lets a key limited to %s call both safety models",
        async (category) => {
            const chat = await moderate(
                {
                    model: "qwen-safety",
                    messages: [{ role: "user", content: "hello" }],
                },
                [safe],
                "/v1/chat/completions",
                100,
                [category],
            );
            expect(chat.response.status, chat.text).toBe(200);
            expect(JSON.parse(chat.text).choices[0].message.content).toBe(safe);
            expect(chat.events).toMatchObject([{ eventType: "generate.text" }]);
            vi.restoreAllMocks();

            const qwen = await moderate({ input: "hello" }, [safe], path, 100, [
                category,
            ]);
            expect(qwen.response.status, qwen.text).toBe(200);
            vi.restoreAllMocks();

            const guardrails = await chatThroughHandler(
                model,
                bedrock,
                async () => Response.json(clean),
                false,
                undefined,
                {
                    path,
                    body: { model, input: "hello" },
                    allowedModels: [category],
                },
            );
            expect(guardrails.response.status, guardrails.text).toBe(200);
            expect(guardrails.events).toMatchObject([
                { eventType: "generate.text", isBilledUsage: true },
            ]);
        },
        30000,
    );

    it("refuses a safety key a normal text model", async () => {
        const { text, calls } = await moderate(
            {
                model: "openai",
                messages: [{ role: "user", content: "hello" }],
            },
            [],
            "/v1/chat/completions",
            100,
            ["safety"],
        );
        // Chat clients get the refusal as a reply with the grant link.
        expect(text).toContain("&category=text&");
        expect(calls).toBe(0);
    });

    it("keeps the existing /text route available", async () => {
        const { response, text } = await moderate(
            {
                model: "qwen-safety",
                messages: [{ role: "user", content: "hello" }],
            },
            [safe],
            "/text",
        );
        expect(response.status, text).toBe(200);
        expect(text).toContain("Safety: Safe");
    });
});

it("rejects buffered QwenGuard classifications without usage before starting SSE", async () => {
    const { response, text, balance, events } = await chatThroughHandler(
        "qwen/qwen3guard-gen-8b",
        "oai.endpoints.kepler.ai.cloud.ovh.net",
        async () =>
            Response.json({
                choices: [
                    {
                        message: { role: "assistant", content: "Safety: Safe" },
                        finish_reason: "stop",
                    },
                ],
            }),
    );
    expect(response.status, text).toBe(502);
    expect(JSON.parse(text).error.code).toBe("BAD_GATEWAY");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(balance.packBalance).toBe(100);
    expect(events.filter((event) => event.isBilledUsage)).toHaveLength(0);
});

it.each([false, true])(
    "preserves Gemini Search source annotations in Responses (stream=%s)",
    async (stream) => {
        const model = "google/gemini-2.5-flash-lite:search";
        const answer = "Source [1]";
        const source = {
            url: "https://example.com/article",
            title: "An example source",
            start_index: 7,
            end_index: 10,
        };
        const annotations = [
            {
                type: "url_citation",
                url_citation: { ...source, content: "Excerpt" },
            },
        ];
        const prompt = `Find a source for today's news ${crypto.randomUUID()}`;
        const { response, text, calls } = await chatThroughHandler(
            model,
            "openrouter.ai",
            async (request) => {
                expect(new URL(request.url).pathname).toBe(
                    "/api/v1/chat/completions",
                );
                expect(await request.json()).toMatchObject({
                    plugins: [{ id: "web", engine: "exa" }],
                });
                if (!stream) {
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: answer,
                                    annotations,
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage,
                    });
                }
                return new Response(
                    [
                        { choices: [{ delta: { annotations } }] },
                        { choices: [{ delta: { content: answer } }] },
                        { choices: [{ delta: {}, finish_reason: "stop" }] },
                        { choices: [], usage },
                        "[DONE]",
                    ]
                        .map((chunk) =>
                            chunk === "[DONE]"
                                ? "data: [DONE]\n\n"
                                : `data: ${JSON.stringify(chunk)}\n\n`,
                        )
                        .join(""),
                    { headers: { "content-type": "text/event-stream" } },
                );
            },
            stream,
            prompt,
            { path: "/v1/responses", body: { model, input: prompt, stream } },
        );
        expect(response.status, text).toBe(200);
        expect(calls).toBe(1);
        const annotation = { type: "url_citation", ...source };
        const expectedText = {
            type: "output_text",
            text: answer,
            annotations: [annotation],
        };
        if (!stream) {
            expect(JSON.parse(text).output[0].content[0]).toMatchObject(
                expectedText,
            );
            return;
        }
        const events = text
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .map((line) => JSON.parse(line.slice(6)));
        const completed = events.find(
            (event) => event.type === "response.completed",
        );
        const message = completed.response.output[0];
        expect(message.content[0]).toMatchObject(expectedText);
        expect(events).toContainEqual(
            expect.objectContaining({
                type: "response.output_text.annotation.added",
                annotation,
                annotation_index: 0,
                content_index: 0,
                output_index: 0,
                item_id: message.id,
            }),
        );
    },
);

it.each([false, true])(
    "classifies Gemini search errors by the provider reason, not echoed input (policy=%s)",
    async (policy) => {
        let attempt = 0;
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                "google/gemini-2.5-flash-lite:search",
                ["openrouter.ai", "ai-gateway.vercel.sh"],
                async () => {
                    if (attempt++ === 0) {
                        return Response.json(
                            {
                                error: {
                                    code: policy ? 403 : 429,
                                    message: policy
                                        ? "Gemini blocked the request: PROHIBITED_CONTENT"
                                        : "Provider returned error",
                                },
                                request: { prompt: "Explain the NSFW label" },
                            },
                            { status: policy ? 403 : 429 },
                        );
                    }
                    return Response.json({
                        choices: [
                            {
                                index: 0,
                                message: {
                                    role: "assistant",
                                    content: "Recovered",
                                },
                                finish_reason: "stop",
                            },
                        ],
                        usage,
                    });
                },
                false,
            );
        expect(response.status, text).toBe(policy ? 422 : 200);
        expect(calls).toBe(policy ? 1 : 2);
        const final = events.filter((event) => event.isFinal);
        expect(final).toHaveLength(1);
        if (policy) {
            expect(JSON.parse(text).error.code).toBe(
                "content_policy_violation",
            );
            expect(balance.packBalance).toBe(100);
            expect(final[0].isBilledUsage).toBe(false);
        } else {
            expect(JSON.parse(text).choices[0].message.content).toBe(
                "Recovered",
            );
            expect(events).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        isFinal: false,
                        responseStatus: 502,
                        fallbackUsed: false,
                    }),
                    expect.objectContaining({
                        isFinal: true,
                        responseStatus: 200,
                        fallbackUsed: true,
                        isBilledUsage: true,
                    }),
                ]),
            );
            expect(events.filter((event) => event.isBilledUsage)).toHaveLength(
                1,
            );
            expect(final[0].totalPrice).toBeCloseTo(
                100 - balance.packBalance,
                10,
            );
        }
    },
);

it.each([
    { status: 400, details: undefined },
    {
        status: 422,
        details: { message: "Gemini blocked the request: PROHIBITED_CONTENT" },
    },
])(
    "does not retry or bill embedded $status errors matching Workerd",
    async ({ status, details }) => {
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                "openai/gpt-5-nano",
                ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
                JSON.stringify({
                    error: {
                        message: "Network connection lost.",
                        code: 400,
                        details,
                    },
                }),
                false,
            );
        expect(response.status, text).toBe(status);
        expect(calls).toBe(1);
        expect(balance.packBalance).toBe(100);
        expect(events.filter((event) => event.isBilledUsage)).toHaveLength(0);
        expect(events).toContainEqual(
            expect.objectContaining({
                responseStatus: status,
                isBilledUsage: false,
            }),
        );
    },
);

it("drops Vercel's gateway costs from Chat usage", () => {
    expect(
        publicUsage({ ...clientUsage, gateway_cost: 0.1, market_cost: 0.2 }),
    ).toEqual(clientUsage);
});

it.each([
    // Vercel's receipt sets our cost; the caller pays the listed token rates.
    ["z-ai/glm-5.4", "ai-gateway.vercel.sh", false, 0.5, 0.0036],
    ["z-ai/glm-5.4", "ai-gateway.vercel.sh", true, 0.5, 0.0036],
    // OpenRouter's receipt plus its 5.5% credit fee.
    ["mistralai/mistral-5-flash", "openrouter.ai", false, 0.5275, 0.5275],
    ["mistralai/mistral-5-flash", "openrouter.ai", true, 0.5275, 0.5275],
    // Tokens at the listed rates ($0.0015) plus one search ($0.0025).
    ["perplexity/sonar", "api.perplexity.ai", false, 0.004, 0.004],
    ["perplexity/sonar", "api.perplexity.ai", true, 0.004, 0.004],
] as const)(
    "hides provider costs and routing on /v1/responses but bills them (%s via %s, stream=%s)",
    async (model, host, stream, cost, price) => {
        const tokens = {
            input_tokens: 1000,
            output_tokens: 500,
            total_tokens: 1500,
        };
        const upstream = {
            id: "resp_1",
            object: "response",
            created_at: 1,
            status: "completed",
            model,
            output: [
                {
                    id: "msg_1",
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [
                        { type: "output_text", text: "🌼", annotations: [] },
                    ],
                },
            ],
            metadata: { caller: "kept" },
            usage: {
                ...tokens,
                ...(host === "openrouter.ai" && {
                    cost: 0.5,
                    cost_details: { upstream_inference_cost: 0.5 },
                }),
                ...(host === "api.perplexity.ai" && {
                    cost: { currency: "USD", total_cost: 0.5 },
                    tool_calls_details: {
                        search_web: { cost_usd: 0.25, invocation: 1 },
                    },
                }),
            },
            ...(host === "ai-gateway.vercel.sh" && {
                provider_metadata: {
                    gateway: {
                        cost: "0.5",
                        routing: { finalProvider: "baseten" },
                    },
                },
            }),
        };
        const { usage: _usage, ...started } = upstream;
        const delta =
            'data: {"type":"response.output_text.delta","delta":"🌼"}\n\n';
        const run = (body: Record<string, unknown>) =>
            chatThroughHandler(
                model,
                host,
                stream
                    ? `data: ${JSON.stringify({ type: "response.created", response: { ...started, usage: null } })}\n\n${delta}data: ${JSON.stringify({ type: "response.completed", response: body })}\n\n`
                    : JSON.stringify(body),
                stream,
                undefined,
                {
                    path: "/v1/responses",
                    body: { model, stream, input: "Hello" },
                },
            );
        const { response, text, events, balance } = await run(upstream);
        expect(response.status, text).toBe(200);
        expect(text).not.toMatch(/cost|routing|gateway|baseten/i);
        if (stream) expect(text).toContain(delta);
        const { provider_metadata: _metadata, ...visible } =
            upstream as typeof upstream & { provider_metadata?: unknown };
        const completed = stream
            ? JSON.parse(text.trim().split("data: ").at(-1) as string).response
            : JSON.parse(text);
        expect(completed).toEqual({
            ...visible,
            usage: {
                ...tokens,
                ...(host === "api.perplexity.ai" && {
                    tool_calls_details: { search_web: { invocation: 1 } },
                }),
            },
        });
        const billed = events.filter((event) => event.isBilledUsage);
        expect(billed).toHaveLength(1);
        expect(billed[0].tokenCountPromptText).toBe(1000);
        expect(billed[0].totalPrice).toBeGreaterThan(0);
        expect(100 - balance.packBalance).toBeCloseTo(
            billed[0].totalPrice as number,
            8,
        );
        expect(billed[0].totalCost).toBeCloseTo(cost, 10);
        expect(billed[0].totalPrice).toBeCloseTo(price, 10);
        if (host === "api.perplexity.ai")
            expect(billed[0].adjustmentCosts).toEqual({
                "perplexity.web_search.v1": 0.0025,
            });
    },
);

it("drops OpenRouter's provider cost from client streams", async () => {
    const model = "cohere/command-a-plus";
    const wire = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "🌼" } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`;
    const { response, text, calls } = await chatThroughHandler(
        model,
        "openrouter.ai",
        wire,
    );
    expect(response.status, text).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(model);
    expect(calls).toBe(1);
    expect(text).toContain("🌼");
    expect(text).toContain(JSON.stringify(clientUsage));
    expect(text).toContain("data: [DONE]\n\n");
    expect(text).not.toContain("cost");
});

it("drops OpenRouter's provider cost from non-streaming completions", async () => {
    const model = "cohere/command-a-plus";
    const wire = JSON.stringify({
        id: "gen-nonstream",
        object: "chat.completion",
        created: 1760000000,
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: "🌼 hello" },
                finish_reason: "stop",
            },
        ],
        usage,
    });
    const { response, text, calls } = await chatThroughHandler(
        model,
        "openrouter.ai",
        wire,
        false,
    );
    expect(response.status, text).toBe(200);
    expect(calls).toBe(1);
    expect(JSON.parse(text).usage).toEqual(clientUsage);
    expect(text).not.toContain("cost");
});

it("returns tool-call signatures in Google's extra_content field from non-streaming completions", async () => {
    const model = "cohere/command-a-plus";
    const wire = JSON.stringify({
        id: "gen-signed",
        object: "chat.completion",
        created: 1760000000,
        model,
        choices: [
            {
                index: 0,
                message: {
                    role: "assistant",
                    tool_calls: [
                        {
                            id: "call_1",
                            type: "function",
                            function: {
                                name: "read_file",
                                arguments: "{}",
                                thought_signature: "sig",
                            },
                        },
                    ],
                },
                finish_reason: "tool_calls",
            },
        ],
        usage,
    });
    const { response, text } = await chatThroughHandler(
        model,
        "openrouter.ai",
        wire,
        false,
    );
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).choices[0].message.tool_calls[0]).toMatchObject({
        function: { thought_signature: "sig" },
        extra_content: { google: { thought_signature: "sig" } },
    });
});

it.each([null, "", " \n\t"])(
    "returns empty content %j as the provider sent it and bills its usage",
    async (content) => {
        const model = "cohere/command-a-plus";
        const wire = JSON.stringify({
            id: "empty-completion",
            object: "chat.completion",
            model,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content },
                    finish_reason: "stop",
                },
            ],
            usage,
        });
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                model,
                "openrouter.ai",
                wire,
                false,
                `Empty completion ${crypto.randomUUID()}`,
            );
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text).choices[0].finish_reason).toBe("stop");
        expect(calls).toBe(1);
        const final = events.find((event) => event.isFinal);
        expect(final).toMatchObject({
            responseStatus: 200,
            isBilledUsage: true,
            errorResponseCode: "empty_answer",
            errorMessage: "chat_empty_stop",
            tokenCountPromptText: usage.prompt_tokens,
            tokenCountCompletionText: usage.completion_tokens,
        });
        expect(final?.totalPrice).toBeGreaterThan(0);
        expect(balance.packBalance).toBeCloseTo(
            100 - (final?.totalPrice ?? 0),
            8,
        );
    },
);

it("compares native and normalized empty finishes by diagnostic", () => {
    expect(
        emptyChatDiagnostic([
            { finish_reason: "stop", native_finish_reason: "STOP" },
            { finish_reason: "stop" },
        ]),
    ).toBe("chat_empty_stop");
    expect(emptyChatDiagnostic([])).toBe("chat_empty_unknown");
    expect(
        emptyChatDiagnostic([
            { finish_reason: "stop" },
            { finish_reason: "length" },
        ]),
    ).toBe("chat_empty_unknown");
});

it("falls back after a provider error finish on '/v1/responses'", async () => {
    const model = "xiaomi/mimo-v2.6-pro";
    const prompt = `Responses error finish ${crypto.randomUUID()}`;
    const { response, text, calls } = await chatThroughHandler(
        model,
        ["api.novita.ai", "api.deepinfra.com"],
        async (request) => {
            const failed = new URL(request.url).hostname === "api.novita.ai";
            return Response.json({
                model,
                choices: [
                    {
                        message: {
                            role: "assistant",
                            content: failed ? "" : "Recovered answer",
                        },
                        finish_reason: failed ? "error" : "stop",
                    },
                ],
                usage,
            });
        },
        false,
        prompt,
        {
            path: "/v1/responses",
            body: { model, stream: false, input: prompt },
        },
    );
    expect(response.status, text).toBe(200);
    expect(calls).toBe(2);
    expect(JSON.parse(text).status).toBe("completed");
    expect(text).toContain("Recovered answer");
});

it("returns an empty Gemini answer from the first route and notes its native finish", async () => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue("test-token");
    const model = "google/gemini-4-neon";
    const { response, text, calls, events, balance } = await chatThroughHandler(
        model,
        ["portkey.test", "openrouter.ai"],
        async () =>
            Response.json({
                model,
                choices: [
                    {
                        message: { role: "assistant", content: null },
                        finish_reason: "stop",
                        native_finish_reason: "MALFORMED_FUNCTION_CALL",
                    },
                ],
                usage,
            }),
        false,
    );
    expect(response.status, text).toBe(200);
    expect(calls).toBe(1);
    const attempts = events.filter(
        (event) => event.eventType === "generate.text",
    );
    expect(attempts).toMatchObject([
        {
            isFinal: true,
            isBilledUsage: true,
            responseStatus: 200,
            errorResponseCode: "empty_answer",
            errorMessage: "chat_empty_invalid_tool_call",
        },
    ]);
    expect(balance.packBalance).toBeCloseTo(100 - attempts[0].totalPrice, 8);
});

const chatProtocolCases = [
    {
        path: "/v1/chat/completions",
        model: "openai/gpt-5-nano" as const,
        host: ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
        limit: 60,
        limitField: "max_tokens",
    },
    {
        path: "/v1/messages",
        model: "openai/gpt-5-nano" as const,
        host: ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
        limit: 1,
        limitField: "max_tokens",
    },
    {
        path: "/v1/responses",
        model: "xiaomi/mimo-v2.6-pro" as const,
        host: ["api.novita.ai", "api.deepinfra.com"],
        limit: 60,
        limitField: "max_output_tokens",
    },
];

it("keeps stream usage under gateway control and bills once", async () => {
    const model = "openai/gpt-5.5";
    let upstream: unknown;
    const { response, text, calls, events, balance } = await chatThroughHandler(
        model,
        "myceli-prod-swedencentral.openai.azure.com",
        async (request) => {
            upstream = await request.json();
            return new Response(
                `data: {"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: ${JSON.stringify({ choices: [], usage: clientUsage })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
            );
        },
        true,
        undefined,
        {
            path: "/v1/chat/completions",
            body: {
                model,
                stream: true,
                stream_options: { include_usage: false },
                messages: [{ role: "user", content: "Hi" }],
            },
        },
    );
    expect(upstream).toMatchObject({ stream_options: { include_usage: true } });
    expect(response.status, text).toBe(200);
    expect(calls).toBe(1);
    expect(text).toContain("Hello");
    expect(text).toContain("[DONE]");
    const billed = events.filter((event) => event.isBilledUsage);
    expect(billed).toHaveLength(1);
    const { totalPrice } = calculatePrice(model, {
        promptTextTokens: clientUsage.prompt_tokens,
        completionTextTokens: clientUsage.completion_tokens,
    });
    expect(totalPrice).toBeGreaterThan(0);
    expect(billed[0].totalPrice).toBeCloseTo(totalPrice, 8);
    expect(100 - balance.packBalance).toBeCloseTo(totalPrice, 8);
});

const deepSeekFlash = {
    model: "deepseek/deepseek-v4.1-flash-1017",
    host: "myceli-prod-swedencentral.openai.azure.com",
    limit: 16,
} as const;

it.each<{
    name: string;
    path?: string;
    method?: "GET" | "POST";
    stream?: boolean;
    waived?: boolean;
    tier?: number;
    exhausted?: boolean;
    unavailable?: boolean;
    earlierTrace?: boolean;
    extra?: Record<string, unknown>;
    options?: Record<string, unknown>;
    output?: Record<string, unknown> & {
        provider_metadata?: Record<string, unknown>;
    };
}>([
    { name: "implicit reasoning", stream: false, waived: true },
    { name: "implicit reasoning stream", stream: true, waived: true },
    {
        name: "DeepSeek trace omitted from GET /text",
        path: "/text",
        method: "GET",
        output: { content: "", reasoning_content: "useful trace" },
        waived: true,
    },
    {
        name: "DeepSeek trace visible on streaming /text",
        path: "/text",
        stream: true,
        output: { content: "", reasoning_content: "useful trace" },
    },
    {
        name: "DeepSeek trace omitted from plain text",
        path: "/text",
        output: { content: "", reasoning_content: "useful trace" },
        waived: true,
    },
    {
        name: "DeepSeek trace returned in the /text JSON fallback",
        path: "/text",
        output: { content: null, reasoning_content: "useful trace" },
    },
    {
        name: "DeepSeek trace returned as a thinking block",
        path: "/v1/messages",
        output: { content: "", reasoning_content: "useful trace" },
    },
    {
        name: "hidden reasoning in Messages",
        path: "/v1/messages",
        output: { content: "" },
        waived: true,
    },
    ...[false, true].flatMap((stream) => [
        {
            name: `gateway-only metadata, stream=${stream}`,
            stream,
            waived: true,
            output: {
                provider_metadata: {
                    gateway: { routing: { finalProvider: "test" } },
                },
            },
        },
        {
            name: `public provider data, stream=${stream}`,
            stream,
            output: {
                provider_metadata: {
                    gateway: {},
                    other: { citation: "https://example.com" },
                },
            },
        },
        {
            name: `DeepSeek visible reasoning, stream=${stream}`,
            stream,
            output: {
                reasoning_content: "useful trace",
                provider_metadata: { gateway: {} },
            },
        },
    ]),
    {
        name: "top-level images",
        extra: { images: [{ url: "https://example.com/image" }] },
    },
    {
        name: "streamed top-level output",
        stream: true,
        extra: { output_text: "useful answer" },
    },
    { name: "Quest wallet", tier: 100, waived: true },
    { name: "exhausted global allowance", exhausted: true },
    { name: "unavailable allowance", unavailable: true },
    { name: "small caller limit", options: { max_tokens: 16 } },
    {
        name: "unknown provider controls",
        options: { thinking: { type: "enabled" } },
    },
    { name: "refusal", output: { refusal: "Declined" } },
    { name: "search citations", extra: { citations: ["https://example.com"] } },
    { name: "reasoning in an earlier delta", stream: true, earlierTrace: true },
    {
        name: "visible reasoning",
        output: { reasoning_content: "useful trace" },
    },
    {
        name: "streamed reasoning",
        stream: true,
        output: { reasoning: "useful trace" },
    },
    { name: "explicit effort", options: { reasoning_effort: "high" } },
    { name: "nested effort", options: { reasoning: { effort: "high" } } },
    { name: "caller stop", options: { stop: ["x"] } },
    { name: "partial text", output: { content: "partial" } },
    {
        name: "tool call",
        output: {
            tool_calls: [
                {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "lookup", arguments: "{}" },
                },
            ],
        },
    },
])(
    "settles an exhausted budget once for $name",
    async ({
        path = "/v1/chat/completions",
        method = "POST",
        stream = false,
        waived = false,
        options,
        output,
        tier = 0,
        exhausted = false,
        unavailable = false,
        earlierTrace = false,
        extra,
    }) => {
        const { model, host } = deepSeekFlash;
        const db = drizzle(env.DB);
        if (exhausted)
            await db.run(
                sql`INSERT INTO empty_answer_spend VALUES (date('now'),1000000000)`,
            );
        if (unavailable) {
            await db.run(sql`CREATE TRIGGER reject_test_spend BEFORE INSERT ON empty_answer_spend
                BEGIN SELECT RAISE(ABORT,'spend unavailable'); END`);
            onTestFinished(async () => {
                await db.run(sql`DROP TRIGGER reject_test_spend`);
            });
        }
        const receipt = {
            prompt_tokens: 50,
            completion_tokens: 3000,
            total_tokens: 3050,
            completion_tokens_details: { reasoning_tokens: 3000 },
        };
        const message = { role: "assistant", content: null, ...output };
        const choice = {
            index: 0,
            finish_reason: "length",
            [stream ? "delta" : "message"]: message,
        };
        const prefix = earlierTrace
            ? 'data: {"choices":[{"index":0,"delta":{"reasoning_content":"useful trace"}}]}\n\n'
            : "";
        const wire = stream
            ? `${prefix}data: ${JSON.stringify({ ...extra, choices: [choice] })}\n\ndata: ${JSON.stringify({ choices: [], usage: receipt })}\n\ndata: [DONE]\n\n`
            : JSON.stringify({
                  id: "exhausted",
                  ...extra,
                  object: "chat.completion",
                  model,
                  choices: [choice],
                  usage: receipt,
              });
        const { response, text, calls, balance, events, id, userId } =
            await chatThroughHandler(
                model,
                host,
                wire,
                stream,
                undefined,
                {
                    method,
                    path:
                        method === "GET"
                            ? `/text/${crypto.randomUUID()}?model=${model}&max_tokens=3000`
                            : path,
                    pollenBudget: 1,
                    body: {
                        model,
                        stream,
                        max_tokens: 3000,
                        messages: [
                            { role: "user", content: crypto.randomUUID() },
                        ],
                        ...options,
                    },
                },
                tier,
            );
        expect(response.status, text).toBe(200);
        if (path === "/v1/chat/completions") expect(text).toContain('"length"');
        if (path === "/v1/messages") expect(text).toContain('"max_tokens"');
        if (path === "/text" && waived) expect(text).toBe("");
        expect(text).not.toContain('"gateway"');
        if (output?.reasoning_content && !waived)
            expect(text).toContain("useful trace");
        if (output?.provider_metadata?.other)
            expect(text).toContain('"citation"');
        if (stream) expect(text).toContain("[DONE]");
        expect(calls).toBe(1);
        const final = events.filter((e) => e.isFinal);
        expect(final).toHaveLength(1);
        expect(final[0]).toMatchObject({
            isBilledUsage: !waived,
            tokenCountCompletionReasoning: 3000,
        });
        expect(final[0].totalCost).toBeGreaterThan(0);
        const price = waived
            ? 0
            : calculatePrice(model, {
                  promptTextTokens: 50,
                  completionReasoningTokens: 3000,
              }).totalPrice;
        expect(final[0].totalPrice).toBeCloseTo(price, 8);
        expect(balance.packBalance).toBeCloseTo(100 - price, 8);
        expect(balance.tierBalance).toBe(tier);
        const claims = await db.get<{ count: number }>(
            sql`SELECT COUNT(*) AS count FROM empty_answer_waiver WHERE user_id=${userId}`,
        );
        expect(claims?.count).toBe(waived ? 1 : 0);
        const key = await db.get<{ remaining: number }>(
            sql`SELECT pollen_balance AS remaining FROM apikey WHERE id=${id}`,
        );
        expect(key?.remaining).toBeCloseTo(1 - price, 8);
        expect(
            await db.get(
                sql`SELECT id FROM wallet_hold WHERE user_id=${userId}`,
            ),
        ).toBeFalsy();
        if (waived)
            expect(final[0]).toMatchObject({
                errorResponseCode: "empty_answer",
                errorMessage: "chat_empty_length",
            });
    },
);

it.each([
    ...chatProtocolCases,
    {
        ...deepSeekFlash,
        path: "/v1/chat/completions",
        limitField: "max_tokens",
    },
    { ...chatProtocolCases[0], limitField: "max_completion_tokens" },
])(
    "returns an exhausted reasoning budget on $path ($limitField=$limit) as a billed answer, without fallback",
    async ({ path, model, host, limit, limitField }) => {
        const completionTokens = Math.max(limit, 16);
        const wire = JSON.stringify({
            id: "reasoning-budget-exhausted",
            object: "chat.completion",
            model,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "" },
                    finish_reason: "length",
                },
            ],
            usage: {
                prompt_tokens: 50,
                completion_tokens: completionTokens,
                total_tokens: 50 + completionTokens,
                completion_tokens_details: {
                    reasoning_tokens: completionTokens,
                },
            },
        });
        const prompt = `Exhausted reasoning budget ${crypto.randomUUID()}`;
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                model,
                host,
                async (request) => {
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    expect(body.max_completion_tokens ?? body.max_tokens).toBe(
                        completionTokens,
                    );
                    if (model === deepSeekFlash.model)
                        expect(body.reasoning_effort).toBe("high");
                    else expect(body).not.toHaveProperty("reasoning_effort");
                    return new Response(wire, {
                        headers: { "content-type": "application/json" },
                    });
                },
                false,
                prompt,
                {
                    path,
                    body: {
                        model,
                        stream: false,
                        [limitField]: limit,
                        ...(path === "/v1/responses"
                            ? { input: prompt }
                            : {
                                  messages: [{ role: "user", content: prompt }],
                              }),
                    },
                },
            );
        expect(response.status, text).toBe(200);
        const body = JSON.parse(text);
        if (path === "/v1/messages")
            expect(body.stop_reason).toBe("max_tokens");
        else if (path === "/v1/responses")
            expect(body.status).toBe("incomplete");
        else expect(body.choices[0].finish_reason).toBe("length");
        expect(calls).toBe(1);
        expect(balance.packBalance).toBeCloseTo(
            100 -
                calculatePrice(model, {
                    promptTextTokens: 50,
                    completionReasoningTokens: completionTokens,
                }).totalPrice,
            8,
        );
        const generations = events.filter(
            (event) => event.eventType === "generate.text",
        );
        expect(generations).toHaveLength(1);
        expect(generations[0]).toMatchObject({
            isFinal: true,
            isBilledUsage: true,
            responseStatus: 200,
            errorResponseCode: "empty_answer",
            errorMessage: "chat_empty_length",
            resolvedModelRequested: model,
            modelUsed: model,
        });
    },
);

it.each<{
    name: string;
    finish: string;
    native?: string;
    delta?: Record<string, unknown>;
    diagnostic: string;
}>([
    { name: "a stop finish", finish: "stop", diagnostic: "chat_empty_stop" },
    {
        name: "a native malformed tool call",
        finish: "stop",
        native: "MALFORMED_FUNCTION_CALL",
        diagnostic: "chat_empty_invalid_tool_call",
    },
    {
        name: "a length finish after visible reasoning",
        finish: "length",
        delta: { reasoning_content: "visible thinking" },
        diagnostic: "chat_empty_length",
    },
])(
    "streams an empty answer ending with $name as the provider sent it, billed from its usage",
    async ({ finish, native, delta = {}, diagnostic }) => {
        const model = "openai/gpt-5-nano";
        const receipt = {
            prompt_tokens: 50,
            completion_tokens: 60,
            total_tokens: 110,
            completion_tokens_details: { reasoning_tokens: 10 },
        };
        const wire = `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}

data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: finish, native_finish_reason: native }] })}

data: ${JSON.stringify({ choices: [], usage: receipt })}

data: [DONE]

`;
        const { response, text, calls, events, balance } =
            await chatThroughHandler(
                model,
                ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
                async () =>
                    new Response(wire, {
                        headers: { "content-type": "text/event-stream" },
                    }),
                true,
                `Chat stream empty ${crypto.randomUUID()}`,
            );
        expect(response.status, text).toBe(200);
        expect(calls).toBe(1);
        expect(text).toContain(`"finish_reason":"${finish}"`);
        expect(text).toContain("data: [DONE]");
        expect(text).not.toContain('"error"');
        const final = events.filter((event) => event.isFinal);
        expect(final).toHaveLength(1);
        expect(final[0]).toMatchObject({
            isBilledUsage: true,
            responseStatus: 200,
            errorResponseCode: "empty_answer",
            errorMessage: diagnostic,
        });
        expect(final[0].totalPrice).toBeGreaterThan(0);
        expect(balance.packBalance).toBeCloseTo(100 - final[0].totalPrice, 8);
    },
);

it.each(["output_token_limit_exceeded", "upstream_error"])(
    "does not bill a provider error that uses the gateway code %s",
    async (code) => {
        const result = await chatThroughHandler(
            "openai/gpt-5-nano",
            "myceli-prod-eastus.openai.azure.com",
            `data: {"choices":[{"index":0,"delta":{"reasoning":"thinking"},"finish_reason":"length"}]}

data: ${JSON.stringify({ choices: [], usage })}

data: ${JSON.stringify({ error: { code, message: "Provider failed" } })}

data: [DONE]

`,
        );
        expect(result.text).toContain("Provider failed");
        expect(
            result.events.find((event) => event.isFinal)?.isBilledUsage,
        ).toBe(false);
        expect(result.balance.packBalance).toBe(100);
    },
);

it.each([
    { name: "partial text", delta: { content: "partial" }, withUsage: true },
    { name: "refusal", delta: { refusal: "Declined" }, withUsage: true },
    { name: "audio", delta: { audio: { data: "YQ==" } }, withUsage: true },
    {
        name: "tool output",
        delta: {
            tool_calls: [
                {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "lookup", arguments: "{}" },
                },
            ],
        },
        withUsage: true,
    },
    {
        name: "missing usage",
        delta: { reasoning_content: "visible thinking" },
        withUsage: false,
    },
])(
    "keeps the existing Kimi stream behavior for $name",
    async ({ delta, withUsage }) => {
        const result = await chatThroughHandler(
            "moonshotai/kimi-k2.6",
            "myceli-prod-eastus.openai.azure.com",
            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}

data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}

${
    withUsage
        ? `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}

`
        : ""
}data: [DONE]

`,
        );
        expect(result.text).not.toContain("output_token_limit_exceeded");
        const final = result.events.find((event) => event.isFinal);
        expect(final?.isBilledUsage).toBe(withUsage);
        if (withUsage) {
            expect(result.text).toContain("[DONE]");
            expect(result.text).toContain('"finish_reason":"length"');
            expect(result.balance.packBalance).toBeLessThan(100);
        } else {
            expect(result.text).toContain("usage_missing");
            expect(result.balance.packBalance).toBe(100);
        }
    },
);

it("serves Maverick through pinned Parasail after Azure throttles and records both statuses", async () => {
    const model = "meta/llama-4-maverick";
    const fallback = `${model}:openrouter:parasail-fp8`;
    const { response, text, calls, balance, events } = await chatThroughHandler(
        model,
        ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
        async (request) => {
            if (new URL(request.url).hostname !== "openrouter.ai") {
                return new Response(null, { status: 429 });
            }
            expect(await request.json()).toMatchObject({
                model: "meta-llama/llama-4-maverick",
                provider: { only: ["parasail/fp8"], allow_fallbacks: false },
            });
            return Response.json({
                id: "maverick-recovered",
                object: "chat.completion",
                model: "meta-llama/llama-4-maverick",
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: "Recovered answer",
                        },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 100,
                    completion_tokens: 20,
                    total_tokens: 120,
                    prompt_tokens_details: {
                        cached_tokens: 30,
                        image_tokens: 20,
                    },
                },
            });
        },
        false,
    );
    expect(response.status, text).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(fallback);
    expect(calls).toBe(2);

    const generationEvents = events.filter(
        (event) => event.eventType === "generate.text",
    );
    expect(generationEvents).toHaveLength(2);
    expect(generationEvents.find((event) => !event.isFinal)).toMatchObject({
        modelUsed: model,
        modelProviderUsed: "azure",
        responseStatus: 502,
        upstreamStatus: 429,
        errorMessage: "rate_limited",
        isBilledUsage: false,
    });
    const final = generationEvents.find((event) => event.isFinal);
    expect(final).toMatchObject({
        modelUsed: fallback,
        modelProviderUsed: "openrouter",
        responseStatus: 200,
        isBilledUsage: true,
    });
    expect(final?.totalCost).toBeCloseTo(0.000052328, 12);
    expect(final?.totalPrice).toBeCloseTo(0.00003375, 12);
    expect(balance.packBalance).toBeCloseTo(100 - 0.00003375, 10);
});

it("falls back from a failed completion and only bills the successful provider", async () => {
    const model = "openai/gpt-5-nano";
    const { response, text, calls, events } = await chatThroughHandler(
        model,
        ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
        async (request) => {
            const fallback = new URL(request.url).hostname === "openrouter.ai";
            return Response.json({
                id: "failed-primary",
                object: "chat.completion",
                model,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: fallback
                                ? "Recovered answer"
                                : "Partial answer",
                        },
                        finish_reason: fallback ? "stop" : "error",
                    },
                ],
                usage,
            });
        },
        false,
    );
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).choices[0].message.content).toBe(
        "Recovered answer",
    );
    expect(calls).toBe(2);
    expect(
        events.filter((event) => event.eventType === "generate.text"),
    ).toEqual([
        expect.objectContaining({ responseStatus: 502, isBilledUsage: false }),
        expect.objectContaining({
            responseStatus: 200,
            isBilledUsage: true,
            modelProviderUsed: "openrouter",
        }),
    ]);
});

it.each([0, 1])(
    "preserves an answered choice at index %s alongside an empty length choice",
    async (answeredIndex) => {
        const model = "openai/gpt-4o-mini";
        const choices = [0, 1].map((index) => ({
            index,
            message: {
                role: "assistant",
                content: index === answeredIndex ? "An answer" : "",
            },
            finish_reason: "length",
        }));
        const { response, text, calls } = await chatThroughHandler(
            model,
            "api.openai.com",
            async (request) => {
                expect(((await request.json()) as { n: number }).n).toBe(2);
                return Response.json({
                    id: "multiple-choices",
                    object: "chat.completion",
                    model,
                    choices,
                    usage,
                });
            },
            false,
            "Two choices",
            {
                path: "/v1/chat/completions",
                body: {
                    model,
                    n: 2,
                    max_tokens: 20,
                    messages: [{ role: "user", content: "Two choices" }],
                },
            },
        );
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text).choices).toEqual(choices);
        expect(calls).toBe(1);
    },
);

it.each(chatProtocolCases)(
    "preserves a partial answer at the output token limit on $path",
    async ({ path, model, host }) => {
        const prompt = `Partial answer ${crypto.randomUUID()}`;
        const { response, text } = await chatThroughHandler(
            model,
            host,
            JSON.stringify({
                id: "partial-completion",
                object: "chat.completion",
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: "A partial answer",
                        },
                        finish_reason: "length",
                    },
                ],
                usage,
            }),
            false,
            prompt,
            {
                path,
                body: {
                    model,
                    stream: false,
                    ...(path === "/v1/responses"
                        ? { input: prompt, max_output_tokens: 20 }
                        : {
                              messages: [{ role: "user", content: prompt }],
                              max_tokens: 20,
                          }),
                },
            },
        );
        expect(response.status, text).toBe(200);
        const body = JSON.parse(text);
        if (path === "/v1/messages") {
            expect(body).toMatchObject({
                content: [{ type: "text", text: "A partial answer" }],
                stop_reason: "max_tokens",
            });
        } else if (path === "/v1/responses") {
            expect(body).toMatchObject({
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                output: [
                    {
                        type: "message",
                        content: [
                            { type: "output_text", text: "A partial answer" },
                        ],
                    },
                ],
            });
        } else {
            expect(body.choices[0]).toMatchObject({
                message: { content: "A partial answer" },
                finish_reason: "length",
            });
        }
    },
);

it.each([
    { content: null, refusal: "I cannot help with that request." },
    {
        content: null,
        audio: {
            id: "audio_1",
            data: "YXVkaW8=",
            transcript: "Hello",
            expires_at: 1900000000,
        },
    },
])("preserves non-text-only completion output %j", async (output) => {
    const model = "cohere/command-a-plus";
    const wire = JSON.stringify({
        id: "non-text-completion",
        object: "chat.completion",
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", ...output },
                finish_reason: "stop",
            },
        ],
        usage,
    });
    const { response, text } = await chatThroughHandler(
        model,
        "openrouter.ai",
        wire,
        false,
    );
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).choices[0].message).toMatchObject(output);
});

it.each([true, false])(
    "stops Luna on Azure refusal or before an incompatible fallback (refusal=%s)",
    async (refusal) => {
        const model = "openai/gpt-5.6-luna";
        const { response, text, calls, balance, events } =
            await chatThroughHandler(
                model,
                [
                    "myceli-prod-eastus-b.openai.azure.com",
                    "bedrock-runtime.us-east-1.amazonaws.com",
                    "api.openai.com",
                ],
                async () =>
                    Response.json(
                        {
                            error: refusal
                                ? { code: "content_filter" }
                                : {
                                      message:
                                          "Your resource has been temporarily blocked for content policy reasons",
                                  },
                        },
                        { status: refusal ? 400 : 403 },
                    ),
                false,
                undefined,
                {
                    path: "/v1/chat/completions",
                    body: {
                        model,
                        max_tokens: 15,
                        messages: [{ role: "user", content: "Hello" }],
                    },
                },
            );
        expect(response.status, text).toBe(refusal ? 422 : 400);
        if (!refusal) expect(text).toContain("at least 16");
        expect(calls).toBe(1);
        expect(balance.packBalance).toBe(100);
        expect(events.filter((event) => event.isBilledUsage)).toHaveLength(0);
    },
);

it("preserves content-filter refusals without treating them as retryable empty output", async () => {
    const model = "cohere/command-a-plus";
    const { response, text, calls } = await chatThroughHandler(
        model,
        "openrouter.ai",
        JSON.stringify({
            id: "filtered-completion",
            object: "chat.completion",
            model,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "" },
                    finish_reason: "content_filter",
                },
            ],
            usage,
        }),
        false,
    );
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).choices[0].finish_reason).toBe("content_filter");
    expect(calls).toBe(1);
});

it("returns Vercel's AI SDK content-filter finish as content_filter, not an empty response", async () => {
    const model = "google/gemini-2.5-flash-lite";
    const wire = JSON.stringify({
        id: "blocked-completion",
        object: "chat.completion",
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: "" },
                finish_reason: "content-filter",
            },
        ],
        usage,
    });
    const chat = await chatThroughHandler(
        model,
        "ai-gateway.vercel.sh",
        wire,
        false,
    );
    expect(chat.response.status, chat.text).toBe(200);
    expect(JSON.parse(chat.text).choices[0].finish_reason).toBe(
        "content_filter",
    );
    expect(chat.calls).toBe(1);
});

it("drops InferencePort's PAYG ledger chunk from client streams", async () => {
    vi.stubEnv("INFERENCEPORT_API_KEY", "test-ip-key");
    const streamUsage = {
        prompt_tokens: 3,
        completion_tokens: 1,
        total_tokens: 4,
    };
    const ledger = {
        payg_credits_charged: 0.0001,
        payg_ledger_entry: { balance_after: 38.9 },
    };
    const wire = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "🌼" } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { ...streamUsage, payg_credits_charged: 0.00005 } })}\n\ndata: ${JSON.stringify({ id: "chatcmpl-proxy-meta", choices: [], payg_usage: ledger })}\n\ndata: [DONE]\n\n`;
    const { response, text, calls, balance } = await chatThroughHandler(
        "inferenceport-ai/lightning-text-v2.1",
        "api.inferenceport.ai",
        wire,
    );
    expect(response.status, text).toBe(200);
    expect(calls).toBe(1);
    expect(text).toContain("🌼");
    expect(text).toContain(JSON.stringify(streamUsage));
    expect(text).toContain("data: [DONE]\n\n");
    expect(text).not.toContain("payg");
    expect(balance.packBalance).toBeCloseTo(100 - 0.0001, 10);
});

it("drops InferencePort's PAYG ledger entry from non-streaming completions", async () => {
    vi.stubEnv("INFERENCEPORT_API_KEY", "test-ip-key");
    const { key, userId } = await createTestApiKey({
        expiresIn: 600,
        user: { packBalance: 100 },
    });
    let calls = 0;
    const wire = JSON.stringify({
        id: "chatcmpl-nonstream",
        object: "chat.completion",
        created: 1760000000,
        model: "inferenceport-ai/lightning-text-v2.1",
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: "🌼 hello" },
                finish_reason: "stop",
            },
        ],
        usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
            payg_credits_charged: 0.0001,
        },
        // Top-level ledger entry, same shape the stream test strips.
        payg_usage: {
            payg_credits_charged: 0.0001,
            payg_ledger_entry: { balance_after: 38.9 },
        },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const target =
            request.headers.get("x-portkey-custom-host") ?? request.url;
        if (new URL(target).host === "api.inferenceport.ai") {
            calls++;
            return new Response(wire, {
                headers: { "content-type": "application/json" },
            });
        }
        return Response.json({ data: [] });
    });
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "inferenceport-ai/lightning-text-v2.1",
                messages: [
                    { role: "user", content: `Hello ${crypto.randomUUID()}` },
                ],
            }),
        }),
        withInlineGenerationCoordinator(env),
        context,
    );
    const text = await response.text();
    await waitOnExecutionContext(context);
    expect(response.status, text).toBe(200);
    expect(calls).toBe(1);
    expect(text).toContain("🌼 hello");
    expect(text).not.toContain("payg");
    expect(text).not.toContain("balance_after");
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(100 - 0.0001, 10);
});

it.each([false, true])(
    "settles Lightning v2 privately through the handler (stream=%s)",
    async (stream) => {
        vi.stubEnv("INFERENCEPORT_API_KEY", "test-ip-key");
        const usage = {
            prompt_tokens: 1819,
            completion_tokens: 1,
            total_tokens: 1820,
            payg_credits_charged: 0.0001,
        };
        const completion = {
            id: "chatcmpl-lightning-v2",
            object: "chat.completion",
            created: 1760000000,
            model: "lightning",
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "OK" },
                    finish_reason: "stop",
                },
            ],
            usage,
        };
        const wire = stream
            ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: ${JSON.stringify({ payg_usage: { payg_credits_charged: 0.0001 } })}\n\ndata: [DONE]\n\n`
            : JSON.stringify(completion);
        const { response, text, calls, balance } = await chatThroughHandler(
            "inferenceport-ai/lightning-text-v2",
            "api.inferenceport.ai",
            wire,
            stream,
        );
        expect(response.status, text).toBe(200);
        expect(calls).toBe(1);
        expect(text).toContain("OK");
        expect(text).not.toContain("payg_");
        expect(balance.packBalance).toBeCloseTo(100 - 0.0001, 10);
    },
);

it("returns 502 and skips caching when GET /text finishes with error", async () => {
    const { key, userId } = await createTestApiKey({
        expiresIn: 600,
        user: { packBalance: 100 },
    });
    let calls = 0;
    const wire = JSON.stringify({
        id: "chatcmpl-text-error",
        object: "chat.completion",
        created: 1760000000,
        model: "cohere/command-a-plus",
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: "partial answer" },
                finish_reason: "error",
                error: { message: "Provider aborted mid-reply" },
            },
        ],
        usage,
    });
    const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const request = new Request(input, init);
            const target =
                request.headers.get("x-portkey-custom-host") ?? request.url;
            if (new URL(target).host === "openrouter.ai") {
                calls++;
                return new Response(wire, {
                    headers: { "content-type": "application/json" },
                });
            }
            return Response.json({ data: [] });
        });
    try {
        const prompt = `text-error-${crypto.randomUUID()}`;
        const url = `https://gen.pollinations.ai/text/${encodeURIComponent(prompt)}?model=cohere/command-a-plus`;
        for (const expectedCalls of [1, 2]) {
            const context = createExecutionContext();
            const response = await worker.fetch(
                new Request(url, {
                    headers: { authorization: `Bearer ${key}` },
                }),
                withInlineGenerationCoordinator(env),
                context,
            );
            const text = await response.text();
            await waitOnExecutionContext(context);
            expect(response.status, text).toBe(502);
            expect(JSON.parse(text)).toMatchObject({
                status: 502,
                error: {
                    code: "BAD_GATEWAY",
                    message: "Provider aborted mid-reply",
                },
            });
            expect(calls).toBe(expectedCalls);
        }
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(balance.packBalance).toBe(100);
    } finally {
        fetchSpy.mockRestore();
    }
});
