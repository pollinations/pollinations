import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { calculateCost, calculatePrice } from "@shared/registry/registry.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.ts";
import { CreateModerationResponseSchema } from "../../src/schemas/moderations.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";
import {
    publicChatChoices,
    publicChatStream,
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
    it.each([false, true])(
        "counts reasoning only if forwarded before cancellation (read=%s)",
        async (read) => {
            const source = new Response(
                'data: {"choices":[{"delta":{"reasoning":"thinking"}}]}\n\n',
            ).body;
            if (!source) throw new Error("Test response has no body");
            const [client, tracking] = source.tee();
            const forwarded = Promise.withResolvers<boolean>();
            const reader = publicChatStream(
                client,
                forwarded.resolve,
            ).getReader();
            expect(await new Response(tracking).text()).toContain("thinking");
            if (read)
                expect(
                    new TextDecoder().decode((await reader.read()).value),
                ).toContain("thinking");
            await reader.cancel();
            expect(await forwarded.promise).toBe(read);
        },
    );
    it("preserves retry instructions on sanitized Vercel streams", async () => {
        const body = new Response("retry: 1500\n\ndata: [DONE]\n\n").body;
        if (!body) throw new Error("Test response has no body");
        const text = await new Response(publicChatStream(body)).text();
        expect(text).toBe("retry: 1500\n\ndata: [DONE]\n\n");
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
        body: Record<string, unknown>;
        expectSettlementBeforeRead?: boolean;
        packBalance?: number;
    },
    tierBalance = 0,
) {
    const { key, userId } = await createTestApiKey({
        expiresIn: 600,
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
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(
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
    return { response, text, calls, balance, events };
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
            { path, body, packBalance },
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
            expect(JSON.parse(text).error.code).toBe("UNPROCESSABLE_ENTITY");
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
    "rejects empty content %j before caching while retaining provider usage",
    async (content) => {
        const model = "cohere/command-a-plus";
        const wire = JSON.stringify({
            id: "empty-completion",
            object: "chat.completion",
            model,
            choices: [
                {
                    index: 0,
                    message: {
                        role: "assistant",
                        content,
                        reasoning_content: "Reasoning alone is not an answer",
                    },
                    finish_reason: "stop",
                },
            ],
            usage,
        });
        const prompt = `Empty completion ${crypto.randomUUID()}`;
        for (let attempt = 0; attempt < 2; attempt++) {
            const { response, text, calls, balance, events } =
                await chatThroughHandler(
                    model,
                    "openrouter.ai",
                    wire,
                    false,
                    prompt,
                );
            expect(response.status, text).toBe(502);
            expect(JSON.parse(text).error.code).toBe("empty_response");
            expect(response.headers.get("x-cache")).not.toBe("HIT");
            expect(calls).toBe(1);
            expect(text).not.toContain("Reasoning alone is not an answer");
            expect(balance.packBalance).toBe(100);
            const final = events.find((event) => event.isFinal);
            expect(final).toMatchObject({
                errorMessage: "chat_empty_stop",
                isBilledUsage: false,
                totalPrice: 0,
                tokenCountPromptText: usage.prompt_tokens,
                tokenCountCompletionText: usage.completion_tokens,
            });
            expect(final?.totalCost).toBeGreaterThan(0);
        }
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

it("reports each empty Gemini attempt without exposing provider finish text", async () => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue("test-token");
    const model = "google/gemini-4-neon";
    const { response, text, events, balance } = await chatThroughHandler(
        model,
        ["portkey.test", "openrouter.ai"],
        async (request) =>
            Response.json({
                model,
                choices: [
                    {
                        message: { role: "assistant", content: null },
                        ...(new URL(request.url).hostname === "openrouter.ai"
                            ? {
                                  finish_reason: "stop",
                                  native_finish_reason:
                                      "MALFORMED_FUNCTION_CALL",
                              }
                            : { finish_reason: "private provider text" }),
                    },
                ],
                usage,
            }),
        false,
    );
    expect(response.status, text).toBe(502);
    expect(JSON.parse(text).error.code).toBe("empty_response");
    expect(balance.packBalance).toBe(100);
    expect(
        events.filter((event) => event.eventType === "generate.text"),
    ).toMatchObject([
        { isFinal: false, errorMessage: "chat_empty_unknown" },
        { isFinal: true, errorMessage: "chat_empty_invalid_tool_call" },
    ]);
    expect(JSON.stringify(events)).not.toContain("private provider text");
});

it("returns a fresh empty completion for a blank Gemini 3.8 Flash OCR image", async () => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue("test-token");
    const model = "google/gemini-3.8-flash";
    const body = {
        model,
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: "Transcribe only visible words." },
                    {
                        type: "image_url",
                        image_url: {
                            url: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAQABABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/ALID/9k=",
                        },
                    },
                ],
            },
        ],
    };
    const wire = JSON.stringify({
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: null },
                finish_reason: "stop",
            },
        ],
        usage,
    });
    for (let i = 0; i < 2; i++) {
        const { response, text, calls, events } = await chatThroughHandler(
            model,
            ["portkey.test", "openrouter.ai"],
            wire,
            false,
            undefined,
            { path: "/v1/chat/completions", body },
        );
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text).choices[0]).toMatchObject({
            finish_reason: "stop",
            message: { content: "" },
        });
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(calls).toBe(1);
        expect(events.filter((event) => event.isBilledUsage)).toMatchObject([
            { modelUsed: model, fallbackUsed: false },
        ]);
    }
});

it("retries an empty Gemini answer when only an earlier user message has an image", async () => {
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue("test-token");
    const model = "google/gemini-3.8-flash";
    const wire = JSON.stringify({
        model,
        choices: [
            {
                message: { role: "assistant", content: null },
                finish_reason: "stop",
            },
        ],
        usage,
    });
    const { response, text, calls } = await chatThroughHandler(
        model,
        ["portkey.test", "openrouter.ai"],
        wire,
        false,
        undefined,
        {
            path: "/v1/chat/completions",
            body: {
                model,
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "image_url",
                                image_url: {
                                    url: "https://example.org/image.jpg",
                                },
                            },
                        ],
                    },
                    { role: "assistant", content: "A photo." },
                    { role: "user", content: "Explain your answer." },
                ],
            },
        },
    );
    expect(response.status, text).toBe(502);
    expect(JSON.parse(text).error.code).toBe("empty_response");
    expect(calls).toBe(2);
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

it("keeps a stop-truncated empty answer as a 200 completion", async () => {
    const model = "openai/gpt-5-nano";
    const host = ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"];
    const wire = JSON.stringify({
        id: "stop-truncated",
        object: "chat.completion",
        model,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: "" },
                finish_reason: "stop",
            },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
    });
    const prompt = `Stop truncation ${crypto.randomUUID()}`;

    const stopped = await chatThroughHandler(
        model,
        host,
        async () =>
            new Response(wire, {
                headers: { "content-type": "application/json" },
            }),
        false,
        prompt,
        {
            path: "/v1/chat/completions",
            body: {
                model,
                stream: false,
                max_tokens: 40,
                stop: ["1"],
                messages: [{ role: "user", content: prompt }],
            },
        },
    );
    expect(stopped.response.status, stopped.text).toBe(200);
    const stoppedBody = JSON.parse(stopped.text);
    expect(stoppedBody.choices[0].message.content).toBe("");
    expect(stoppedBody.choices[0].finish_reason).toBe("stop");

    // Without a configured stop sequence the empty answer is still an error.
    const bare = await chatThroughHandler(
        model,
        host,
        async () =>
            new Response(wire, {
                headers: { "content-type": "application/json" },
            }),
        false,
        `${prompt} bare`,
        {
            path: "/v1/chat/completions",
            body: {
                model,
                stream: false,
                max_tokens: 40,
                messages: [{ role: "user", content: `${prompt} bare` }],
            },
        },
    );
    expect(bare.response.status, bare.text).toBe(502);
    expect(JSON.parse(bare.text).error).toMatchObject({
        code: "empty_response",
    });
});

const deepSeekFlash = {
    model: "deepseek/deepseek-v4.1-flash-1017",
    host: "myceli-prod-swedencentral.openai.azure.com",
    limit: 16,
} as const;
const deepSeekRetry =
    "during reasoning before producing an answer. Raise max_tokens or set reasoning_effort=none";

it("keeps reasoning off and avoids blaming it when DeepSeek reports no reasoning tokens", async () => {
    const prompt = `Short answer ${crypto.randomUUID()}`;
    const { response, text, calls } = await chatThroughHandler(
        "deepseek",
        deepSeekFlash.host,
        async (request) => {
            expect(await request.json()).toMatchObject({
                max_tokens: 16,
                reasoning_effort: "none",
            });
            return Response.json({
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "" },
                        finish_reason: "length",
                    },
                ],
                usage: {
                    prompt_tokens: 50,
                    completion_tokens: 16,
                    total_tokens: 66,
                },
            });
        },
        false,
        prompt,
        {
            path: "/v1/chat/completions",
            body: {
                model: "deepseek",
                messages: [{ role: "user", content: prompt }],
                max_tokens: 16,
                reasoning_effort: "none",
            },
        },
    );
    expect(calls).toBe(1);
    expect(response.status, text).toBe(400);
    expect(JSON.parse(text).error.code).toBe("output_token_limit_exceeded");
    expect(text).not.toContain("during reasoning");
});

it.each([
    ...chatProtocolCases,
    {
        ...deepSeekFlash,
        path: "/v1/chat/completions",
        limitField: "max_tokens",
    },
    { ...chatProtocolCases[0], limitField: "max_completion_tokens" },
])(
    "reports exhausted reasoning budgets on $path ($limitField=$limit) without fallback or caching, retaining usage and error metrics",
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
        for (let attempt = 0; attempt < 2; attempt++) {
            const { response, text, calls, balance, events } =
                await chatThroughHandler(
                    model,
                    host,
                    async (request) => {
                        const body = (await request.json()) as Record<
                            string,
                            unknown
                        >;
                        expect(
                            body.max_completion_tokens ?? body.max_tokens,
                        ).toBe(completionTokens);
                        if (model === deepSeekFlash.model)
                            expect(body.reasoning_effort).toBe("high");
                        else
                            expect(body).not.toHaveProperty("reasoning_effort");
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
                                      messages: [
                                          { role: "user", content: prompt },
                                      ],
                                  }),
                        },
                    },
                );
            expect(response.status, text).toBe(400);
            expect(JSON.parse(text).error).toMatchObject({
                ...(path === "/v1/messages"
                    ? { type: "invalid_request_error" }
                    : { code: "output_token_limit_exceeded" }),
                message: expect.stringContaining(
                    model === deepSeekFlash.model
                        ? deepSeekRetry
                        : "Increase the token limit",
                ),
            });
            expect(calls).toBe(1);
            expect(response.headers.get("x-cache")).not.toBe("HIT");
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
                responseStatus: 400,
                errorResponseCode: "output_token_limit_exceeded",
                resolvedModelRequested: model,
                modelUsed: model,
            });
        }
    },
);

const kimiStream = {
    model: "moonshotai/kimi-k2.6",
    host: "myceli-prod-eastus.openai.azure.com",
} as const;

it.each<{
    name: string;
    model: string;
    host: string;
    fallbackHost?: string;
    fallback?: string;
    limit?: number;
    limitField?: string;
    delta?: Record<string, unknown>;
    visible?: boolean;
    exclude?: boolean;
}>([
    { ...deepSeekFlash, name: "DeepSeek Flash with hidden reasoning" },
    {
        ...deepSeekFlash,
        name: "DeepSeek Flash provider default",
        limit: undefined,
    },
    {
        ...kimiStream,
        name: "reasoning_content",
        delta: { reasoning_content: "visible thinking" },
        visible: true,
    },
    {
        ...kimiStream,
        name: "reasoning",
        delta: { reasoning: "visible thinking" },
        visible: true,
    },
    {
        ...kimiStream,
        name: "reasoning after whitespace",
        delta: { reasoning_content: " ", reasoning: "visible thinking" },
        visible: true,
    },
    {
        ...kimiStream,
        name: "thinking block",
        delta: {
            content_blocks: [{ delta: { thinking: "visible thinking" } }],
        },
        visible: true,
    },
    {
        ...kimiStream,
        name: "reasoning details",
        delta: {
            reasoning_details: [
                { type: "reasoning.text", text: "visible thinking" },
            ],
        },
        visible: true,
    },
    {
        ...kimiStream,
        name: "whitespace",
        delta: { reasoning_content: " \n", reasoning: "  " },
        visible: false,
    },
    {
        ...kimiStream,
        name: "signature only",
        delta: { content_blocks: [{ delta: { signature: "signature" } }] },
        visible: false,
    },
    {
        ...kimiStream,
        name: "excluded",
        delta: { reasoning_content: "visible thinking" },
        exclude: true,
        visible: false,
    },
    {
        ...kimiStream,
        name: "K2.6 primary",
        limit: 1,
    },
    {
        ...kimiStream,
        name: "K2.6 fallback",
        delta: { reasoning_content: "visible thinking" },
        visible: true,
        fallbackHost: "api.deepinfra.com",
        fallback: "moonshotai/kimi-k2.6:deepinfra",
        limit: 1,
    },
    {
        name: "K3 primary",
        model: "moonshotai/kimi-k3",
        host: "polandcentral.api.cognitive.microsoft.com",
        limit: 16,
    },
    {
        name: "K3 provider default",
        model: "moonshotai/kimi-k3",
        host: "polandcentral.api.cognitive.microsoft.com",
    },
    {
        name: "GPT caller limit",
        model: "openai/gpt-5-nano",
        host: "myceli-prod-eastus.openai.azure.com",
        limit: 16,
        limitField: "max_completion_tokens",
    },
    {
        name: "GPT provider default",
        model: "openai/gpt-5-nano",
        host: "myceli-prod-eastus.openai.azure.com",
    },
])(
    "bills an empty length finish only for an explicit cap or forwarded reasoning on $name",
    async ({
        model,
        host,
        fallbackHost,
        fallback,
        limit,
        limitField = "max_tokens",
        delta = {},
        visible = false,
        exclude = false,
    }) => {
        const expected =
            limit == null
                ? {
                      status: 502,
                      code: "empty_response",
                      message:
                          model === deepSeekFlash.model
                              ? deepSeekRetry
                              : "Retry the request",
                  }
                : {
                      status: 400,
                      code: "output_token_limit_exceeded",
                      message:
                          model === deepSeekFlash.model
                              ? deepSeekRetry
                              : "Increase the token limit",
                  };
        const prompt = `Chat stream limit ${crypto.randomUUID()}`;
        const receipt = {
            prompt_tokens: 50,
            completion_tokens: limit ?? 10,
            total_tokens: 50 + (limit ?? 10),
            completion_tokens_details: { reasoning_tokens: limit ?? 10 },
        };
        for (let attempt = 0; attempt < 2; attempt++) {
            const { response, text, calls, balance, events } =
                await chatThroughHandler(
                    model,
                    fallbackHost ? [host, fallbackHost] : host,
                    async (request) => {
                        const body = (await request.json()) as {
                            max_tokens?: number;
                            max_completion_tokens?: number;
                        };
                        expect(
                            body.max_completion_tokens ?? body.max_tokens,
                        ).toBe(limit);
                        if (
                            fallbackHost &&
                            request.headers.has("x-portkey-azure-resource-name")
                        ) {
                            return Response.json(
                                {
                                    error: {
                                        message: "Temporarily unavailable",
                                    },
                                },
                                { status: 503 },
                            );
                        }
                        return new Response(
                            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}

data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}

data: ${JSON.stringify({ choices: [], usage: receipt })}

data: [DONE]

`,
                            {
                                headers: {
                                    "content-type": "text/event-stream",
                                },
                            },
                        );
                    },
                    true,
                    prompt,
                    {
                        path: "/v1/chat/completions",
                        expectSettlementBeforeRead:
                            limit == null && !visible && attempt === 0,
                        body: {
                            model,
                            [limitField]: limit,
                            ...(exclude && { reasoning: { exclude: true } }),
                            stream: true,
                            messages: [{ role: "user", content: prompt }],
                        },
                    },
                );
            expect(response.status, text).toBe(200);
            expect(response.headers.get("x-cache")).not.toBe("HIT");
            expect(calls).toBe(fallback ? 2 : 1);
            expect(text.includes("visible thinking")).toBe(visible);
            const frames = text
                .split("\n")
                .filter((line) => line.startsWith("data: "))
                .map((line) => JSON.parse(line.slice(6)));
            expect(frames.at(-2)?.usage).toEqual(receipt);
            expect(frames.at(-1)?.error).toMatchObject({
                ...expected,
                message: expect.stringContaining(expected.message),
            });
            if (limit == null) {
                expect(frames.at(-1)?.error.message).toContain(
                    visible ? "This attempt is billed" : "This attempt is free",
                );
            }
            expect(text).not.toContain("[DONE]");
            const final = events.filter((event) => event.isFinal);
            expect(final).toHaveLength(1);
            const billed = limit != null || visible;
            if (limit == null)
                expect(final[0].errorMessage).toBe("chat_empty_length");
            expect(final[0]).toMatchObject({
                isBilledUsage: billed,
                responseStatus: expected.status,
                errorResponseCode: expected.code,
                modelUsed: fallback ?? model,
                tokenCountCompletionReasoning: receipt.completion_tokens,
            });
            expect(final[0].totalCost).toBeGreaterThan(0);
            if (billed) expect(final[0].totalPrice).toBeGreaterThan(0);
            else expect(final[0].totalPrice).toBe(0);
            if (visible) {
                expect(final[0].totalPrice).toBeCloseTo(
                    calculatePrice(kimiStream.model, {
                        promptTextTokens: receipt.prompt_tokens,
                        completionReasoningTokens: receipt.completion_tokens,
                    }).totalPrice,
                    8,
                );
            }
            expect(balance.packBalance).toBeCloseTo(
                100 - final[0].totalPrice,
                8,
            );
        }
    },
);

it.each(["output_token_limit_exceeded", "empty_response"])(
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
        expect(result.text).not.toContain("empty_response");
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

it.each([
    { limit: undefined, fallbackAnswer: "" },
    { limit: null, fallbackAnswer: "" },
    { limit: undefined, fallbackAnswer: "Recovered answer" },
])(
    "keeps default token exhaustion retryable ($limit, fallback=$fallbackAnswer)",
    async ({ limit, fallbackAnswer }) => {
        const model = "openai/gpt-5-nano";
        const prompt = `Default budget ${crypto.randomUUID()}`;
        const { response, text, calls, events, balance } =
            await chatThroughHandler(
                model,
                ["myceli-prod-eastus.openai.azure.com", "openrouter.ai"],
                async (request) => {
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    expect(
                        body.max_tokens ?? body.max_completion_tokens,
                    ).toBeUndefined();
                    const content =
                        new URL(request.url).hostname === "openrouter.ai"
                            ? fallbackAnswer
                            : "";
                    return Response.json({
                        id: "default-budget",
                        object: "chat.completion",
                        model,
                        choices: [
                            {
                                index: 0,
                                message: { role: "assistant", content },
                                finish_reason: content ? "stop" : "length",
                            },
                        ],
                        usage,
                    });
                },
                false,
                prompt,
                {
                    path: "/v1/chat/completions",
                    body: {
                        model,
                        max_tokens: limit,
                        max_completion_tokens: limit,
                        messages: [{ role: "user", content: prompt }],
                    },
                },
            );
        expect(response.status, text).toBe(fallbackAnswer ? 200 : 502);
        if (fallbackAnswer)
            expect(JSON.parse(text).choices[0].message.content).toBe(
                fallbackAnswer,
            );
        else expect(JSON.parse(text).error.code).toBe("empty_response");
        expect(calls).toBe(2);
        const attempts = events.filter(
            (event) => event.eventType === "generate.text",
        );
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toMatchObject({
            isFinal: false,
            isBilledUsage: false,
            totalPrice: 0,
            responseStatus: 502,
            errorResponseCode: "empty_response",
            errorMessage: "chat_empty_length",
            modelUsed: model,
        });
        expect(attempts[1]).toMatchObject({
            isFinal: true,
            responseStatus: fallbackAnswer ? 200 : 502,
            fallbackUsed: true,
            isBilledUsage: Boolean(fallbackAnswer),
        });
        for (const attempt of attempts) {
            expect(attempt.totalCost).toBeGreaterThan(0);
            expect(attempt.tokenCountPromptText).toBe(usage.prompt_tokens);
        }
        expect(attempts[0].totalCost).toBeCloseTo(
            calculateCost(model, {
                promptTextTokens: usage.prompt_tokens,
                completionTextTokens: usage.completion_tokens,
            }).totalCost,
            12,
        );
        if (fallbackAnswer) expect(attempts[1].totalPrice).toBeGreaterThan(0);
        else expect(attempts[1].totalPrice).toBe(0);
        expect(balance.packBalance).toBeCloseTo(
            100 - attempts[1].totalPrice,
            8,
        );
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

it.each([
    { upstreamModel: "gpt-6-sol", fallbackAnswer: "", tierBalance: 100 },
    {
        upstreamModel: "gpt-6-sol",
        fallbackAnswer: "Recovered answer",
        tierBalance: 100,
    },
    { upstreamModel: "gpt-6-sol", fallbackAnswer: "" },
    { upstreamModel: "gpt-6-sol", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-5.6-terra", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-5.6-luna", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6-astra", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6.1-terra", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6.1-sol", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6.2-astra", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6.2-sol", fallbackAnswer: "Recovered answer" },
    { upstreamModel: "gpt-6-luna", fallbackAnswer: "Recovered answer" },
])(
    "tries the third $upstreamModel route after empty Responses completions (Quest $tierBalance, answer $fallbackAnswer)",
    async ({ upstreamModel, fallbackAnswer, tierBalance = 0 }) => {
        const model = `openai/${upstreamModel}`;
        const { response, text, calls, events, balance } =
            await chatThroughHandler(
                model,
                [
                    "myceli-prod-eastus.openai.azure.com",
                    "myceli-prod-eastus-b.openai.azure.com",
                    "bedrock-runtime.us-east-1.amazonaws.com",
                    "api.openai.com",
                ],
                async (request) => {
                    const body = (await request.json()) as {
                        model?: string;
                        stream?: boolean;
                    };
                    const direct =
                        new URL(request.url).hostname === "api.openai.com";
                    if (direct) expect(body.model).toBe(upstreamModel);
                    const content = direct ? fallbackAnswer : "";
                    const completion = {
                        id: "resp_empty_news",
                        model: upstreamModel,
                        status: "completed",
                        output: [
                            {
                                type: "message",
                                role: "assistant",
                                content: [
                                    { type: "output_text", text: content },
                                ],
                            },
                        ],
                        usage: {
                            input_tokens: 3531,
                            output_tokens: 131,
                            total_tokens: 3662,
                            output_tokens_details: { reasoning_tokens: 125 },
                        },
                    };
                    return body.stream
                        ? new Response(
                              `data: ${JSON.stringify({ type: "response.completed", response: completion })}\n\n`,
                              {
                                  headers: {
                                      "content-type": "text/event-stream",
                                  },
                              },
                          )
                        : Response.json(completion);
                },
                false,
                undefined,
                undefined,
                tierBalance,
            );
        const status = fallbackAnswer ? 200 : 502;
        expect(response.status, text).toBe(status);
        if (fallbackAnswer) {
            expect(JSON.parse(text).choices[0].message.content).toBe(
                fallbackAnswer,
            );
        } else {
            expect(JSON.parse(text).error.code).toBe("empty_response");
        }
        expect(calls).toBe(3);
        const attempts = events.filter(
            (event) => event.eventType === "generate.text",
        );
        expect(attempts).toMatchObject([
            {
                modelProviderUsed: "azure",
                isFinal: false,
                responseStatus: 502,
                isBilledUsage: false,
            },
            {
                modelProviderUsed: "aws",
                isFinal: false,
                responseStatus: 502,
                isBilledUsage: false,
            },
            {
                modelProviderUsed: "openai",
                isFinal: true,
                responseStatus: status,
                isBilledUsage: Boolean(fallbackAnswer),
            },
        ]);
        for (const attempt of attempts)
            expect(attempt.totalCost).toBeGreaterThan(0);
        if (fallbackAnswer) expect(attempts[2].totalPrice).toBeGreaterThan(0);
        else expect(attempts[2].totalPrice).toBe(0);
        const spend = await env.DB.prepare(
            "SELECT amount FROM quest_backup_spend WHERE day = date('now')",
        ).first<number>("amount");
        if (tierBalance) {
            // AWS and OpenAI both report costs. Only the final answer can debit the caller.
            expect(spend).toBeCloseTo(
                attempts[1].totalCost + attempts[2].totalCost,
                8,
            );
            expect(balance.tierBalance).toBeCloseTo(
                tierBalance - attempts[2].totalPrice,
                8,
            );
            expect(balance.packBalance).toBe(100);
        } else {
            expect(spend).toBeNull();
            expect(balance.packBalance).toBeCloseTo(
                100 - attempts[2].totalPrice,
                8,
            );
        }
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
