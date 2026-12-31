import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { QUEST_BACKUP_DAILY_CAP } from "@shared/billing/hold-limits.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import { recordQuestBackupSpend } from "@shared/billing/quest-backup-budget.ts";
import { apikey as apiKeyTable } from "@shared/db/better-auth.ts";
import { remapUpstreamStatus } from "@shared/error.ts";
import {
    getPriceDefinitionForModel,
    getRegistryModelDefinition,
} from "@shared/registry/registry.ts";
import {
    test as baseTest,
    createTestApiKey,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { createMockVcr } from "@shared/test/mocks/vcr.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, inject } from "vitest";
import worker from "../src/index.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const snapshotServerUrl = inject("snapshotServerUrl");
const png1x1Base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lPFCAAAAAABJRU5ErkJggg==";
// Decodable 1x1 JPEG from the simulated GPU pool.
const gpuJpeg1x1Base64 =
    "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCPAHFof//Z";
const imageBackendHost = "image-backend.test";
const deepInfraHost = "api.deepinfra.com";
const replicateHost = "api.replicate.com";
const replicateDeliveryHost = "replicate.delivery";

// Perplexity's Agent API lists sources in a search_results item (IDs are not
// in order across searches) and reports cache writes and searches its own way.
const PERPLEXITY_SEARCH_RESULTS = {
    type: "search_results",
    queries: ["vcr sonar"],
    results: [
        {
            id: 2,
            url: "https://example.test/second",
            title: "Second",
            snippet: "two",
            date: null,
            last_updated: "2026-09-22",
            source: "web",
        },
        {
            id: 1,
            url: "https://example.test/first",
            title: "First",
            snippet: "one",
            date: "2026-09-01",
            last_updated: "2026-09-21",
            source: "web",
        },
    ],
};
const PERPLEXITY_USAGE = {
    input_tokens: 4000,
    input_tokens_details: {
        cache_creation_input_tokens: 3500,
        cache_read_input_tokens: 0,
        cached_tokens: 0,
    },
    output_tokens: 100,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 4100,
    tool_calls_details: { search_web: { invocation: 2, cost_usd: 0.005 } },
};

afterEach(async () => {
    await teardownFetchMock();
});

const test = baseTest.extend<{
    mocks: ReturnType<typeof createGenerationMocks>;
}>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        const mocks = createGenerationMocks();
        await use(mocks);
    },
});

function createGenerationMocks() {
    env.PORTKEY_GATEWAY_URL = "https://portkey.test";
    env.AZURE_MYCELI_PROD_IMG_2_SWEDEN_API_KEY =
        "azure-gpt-image-2-sweden-test-key";
    env.AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY =
        "azure-gpt-image-2-eastus2-test-key";
    env.OPENAI_API_KEY = "openai-test-key";
    env.OPENROUTER_API_KEY = "openrouter-test-key";
    env.DASHSCOPE_API_KEY = "test-dashscope-key";
    env.AZURE_MYCELI_PROD_API_KEY = "azure-test-key";
    env.AZURE_MYCELI_PROD_EASTUS_B_API_KEY = "azure-test-key";
    env.DEEPINFRA_API_KEY = "deepinfra-test-key";
    env.NOVITA_API_KEY = "novita-test-key";
    env.REPLICATE_API_TOKEN = "replicate-test-key";
    const portkeyHost = new URL(env.PORTKEY_GATEWAY_URL).host;
    const portkeyState: {
        requests: Record<string, unknown>[];
        failStatus: number | null;
    } = {
        requests: [],
        failStatus: null,
    };
    const fakeChatProvider = async (request: Request) => {
        portkeyState.requests.push(
            (await request.clone().json()) as Record<string, unknown>,
        );
        if (portkeyState.failStatus) {
            return Response.json(
                { error: { message: "chat provider unavailable" } },
                { status: portkeyState.failStatus },
            );
        }
        return fakePortkeyResponse(request);
    };
    const replicateState: {
        requests: Array<{
            body: Record<string, unknown>;
            headers: Record<string, string>;
            url: string;
        }>;
    } = { requests: [] };
    const responsesState: {
        requests: Array<{
            body: Record<string, unknown>;
            headers: Record<string, string>;
            url: string;
        }>;
        omitUsage: boolean;
        failStatus: number | null;
        failResponse:
            | false
            | "server_error"
            | "content_filter"
            | "early_tool_filter"
            | "late_server_error"
            | "duplicate_tool"
            | "early_tool"
            | "malformed_tool"
            | "nested_error"
            | "unavailable";
        /** Answers the first request with exactly these stream events. */
        firstEvents?: Record<string, unknown>[];
        dropAfterFirstEvents?: boolean;
        omitFinalSeparator?: boolean;
        firstHttpError?: { status: number; body: Record<string, unknown> };
        /** Names the first events in the SSE field instead of their JSON. */
        firstEventName?: string;
        /** Answers the second request, the first backup, with this 400. */
        backupRejection?: Record<string, unknown>;
        reportMedia?: boolean;
        wrongStreamContentType: boolean;
        terminalTypeInEventOnly: boolean;
    } = {
        requests: [],
        omitUsage: false,
        failStatus: null,
        failResponse: false,
        wrongStreamContentType: false,
        terminalTypeInEventOnly: false,
    };
    const deepInfraState: { requests: Record<string, unknown>[] } = {
        requests: [],
    };
    const elevenLabsState: { requests: Record<string, unknown>[] } = {
        requests: [],
    };
    const azureSpeechState: {
        requests: Array<{ url: string; body: Record<string, unknown> }>;
    } = { requests: [] };
    const ovhWhisperState: { requests: FormData[] } = { requests: [] };
    const geminiSpeechState: { requests: Record<string, unknown>[] } = {
        requests: [],
    };
    const responsesHandler = async (request: Request) => {
        const body = (await request.clone().json()) as Record<string, unknown>;
        responsesState.requests.push({
            body,
            headers: Object.fromEntries(request.headers.entries()),
            url: request.url,
        });
        if (
            responsesState.requests.length === 1 &&
            responsesState.firstHttpError
        ) {
            const { body, status } = responsesState.firstHttpError;
            return Response.json(body, { status });
        }
        if (responsesState.failStatus) {
            return Response.json(
                { error: { message: "responses provider unavailable" } },
                { status: responsesState.failStatus },
            );
        }
        if (
            responsesState.firstEvents &&
            responsesState.requests.length === 1
        ) {
            const { firstEvents, dropAfterFirstEvents, firstEventName } =
                responsesState;
            if (!body.stream) return Response.json(firstEvents[0].response);
            const chunks = firstEvents.map((event, index) =>
                new TextEncoder().encode(
                    `${firstEventName ? `event: ${firstEventName}\n` : ""}data: ${JSON.stringify(event)}\n${responsesState.omitFinalSeparator && index === firstEvents.length - 1 ? "" : "\n"}`,
                ),
            );
            return new Response(
                new ReadableStream<Uint8Array>({
                    pull(controller) {
                        const chunk = chunks.shift();
                        if (chunk) controller.enqueue(chunk);
                        else if (dropAfterFirstEvents)
                            controller.error(
                                new Error("Network connection lost."),
                            );
                        else controller.close();
                    },
                }),
                { headers: { "content-type": "text/event-stream" } },
            );
        }
        if (
            responsesState.backupRejection &&
            responsesState.requests.length === 2
        ) {
            return Response.json(
                { error: responsesState.backupRejection },
                { status: 400 },
            );
        }
        const perplexity = body.model === "perplexity/sonar";
        const response = {
            id: "resp_direct_test",
            object: "response",
            model: body.model,
            status: "completed",
            output: [
                ...(perplexity ? [PERPLEXITY_SEARCH_RESULTS] : []),
                {
                    id: "msg_direct_test",
                    type: "message",
                    status: "completed",
                    role: "assistant",
                    content: [
                        {
                            type: "output_text",
                            text: "direct response",
                            annotations: [],
                        },
                    ],
                },
            ],
            usage: perplexity
                ? PERPLEXITY_USAGE
                : {
                      input_tokens: 12,
                      input_tokens_details: {
                          cached_tokens: 2,
                          cache_write_tokens: 1,
                          ...(responsesState.reportMedia && {
                              audio_tokens: 2,
                              video_tokens: 3,
                          }),
                      },
                      output_tokens: 7,
                      output_tokens_details: { reasoning_tokens: 3 },
                      total_tokens: 19,
                  },
        };
        if (responsesState.omitUsage) {
            delete (response as { usage?: unknown }).usage;
        }
        if (
            responsesState.failResponse &&
            responsesState.requests.length === 1
        ) {
            if (
                responsesState.failResponse === "early_tool" ||
                responsesState.failResponse === "early_tool_filter" ||
                responsesState.failResponse === "duplicate_tool"
            ) {
                const duplicate =
                    responsesState.failResponse === "duplicate_tool";
                const tool = {
                    type: "response.output_item.done",
                    item: {
                        type: "function_call",
                        call_id: "broken",
                        name: duplicate ? "lookup" : "",
                        arguments: "{}",
                    },
                };
                const events = [
                    tool,
                    ...(duplicate ? [tool] : []),
                    {
                        type: "response.output_text.delta",
                        delta: "must stay hidden",
                    },
                    responsesState.failResponse === "early_tool_filter"
                        ? {
                              type: "response.failed",
                              response: {
                                  ...response,
                                  output: [],
                                  status: "failed",
                                  error: {
                                      code: "content_filter",
                                      message: "provider failed",
                                  },
                              },
                          }
                        : { type: "response.completed", response },
                ];
                return new Response(
                    events
                        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                        .join(""),
                    { headers: { "content-type": "text/event-stream" } },
                );
            }
            if (responsesState.failResponse === "unavailable") {
                return Response.json(
                    { error: { message: "provider unavailable" } },
                    { status: 503 },
                );
            }
            if (
                responsesState.failResponse === "malformed_tool" ||
                responsesState.failResponse === "nested_error"
            ) {
                const event =
                    responsesState.failResponse === "nested_error"
                        ? {
                              type: "error",
                              message: "provider failed",
                              response: { usage: response.usage },
                          }
                        : {
                              type: "response.completed",
                              response: {
                                  ...response,
                                  output: [
                                      {
                                          type: "function_call",
                                          call_id: "call_1",
                                          name: "",
                                          arguments: "{}",
                                      },
                                  ],
                              },
                          };
                return new Response(
                    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                    { headers: { "content-type": "text/event-stream" } },
                );
            }
            const failed = {
                ...response,
                output: [],
                status: "failed",
                error: {
                    code:
                        responsesState.failResponse === "late_server_error"
                            ? "server_error"
                            : responsesState.failResponse,
                    message: "provider failed",
                },
                usage: responsesState.reportMedia ? response.usage : null,
            };
            return body.stream
                ? new Response(
                      `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_failed" } })}\n\n${
                          responsesState.failResponse === "late_server_error"
                              ? `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`
                              : ""
                      }event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: failed })}\n\n`,
                      { headers: { "content-type": "text/event-stream" } },
                  )
                : Response.json(failed);
        }
        if (body.stream) {
            if (responsesState.wrongStreamContentType) {
                return Response.json(response);
            }
            const terminalEvent = {
                ...(responsesState.terminalTypeInEventOnly
                    ? {}
                    : { type: "response.completed" }),
                response,
            };
            const invalidUsageChunk =
                body.input === "vcr invalid usage after valid usage"
                    ? `event: response.completed\ndata: ${JSON.stringify({
                          type: "response.completed",
                          response: {
                              ...response,
                              usage: { input_tokens: 12 },
                          },
                      })}\n\n`
                    : "";
            return new Response(
                `event: response.output_text.delta\ndata: ${JSON.stringify({
                    type: "response.output_text.delta",
                    delta: "direct response",
                })}\n\nevent: response.completed\ndata: ${JSON.stringify(terminalEvent)}\n\n${invalidUsageChunk}`,
                { headers: { "content-type": "text/event-stream" } },
            );
        }
        return Response.json(response);
    };
    const chatOrResponsesHandler = async (request: Request) => {
        if (!new URL(request.url).pathname.endsWith("/chat/completions"))
            return responsesHandler(request);
        portkeyState.requests.push(
            (await request.clone().json()) as Record<string, unknown>,
        );
        return fakePortkeyResponse(request);
    };
    const gptImageState: {
        azureStatus: number;
        openAIRequests: Record<string, unknown>[];
        imageHostRequests: number;
    } = {
        azureStatus: 429,
        openAIRequests: [],
        imageHostRequests: 0,
    };
    return createFetchMock({
        tinybird: createMockTinybird(),
        elevenLabs: {
            state: elevenLabsState,
            handlerMap: {
                "api.elevenlabs.io": async (request: Request) => {
                    elevenLabsState.requests.push(await request.json());
                    return new Response("audio bytes", {
                        headers: { "content-type": "audio/mpeg" },
                    });
                },
            },
            reset: () => {
                elevenLabsState.requests = [];
            },
        },
        azureSpeech: {
            state: azureSpeechState,
            handlerMap: {
                "myceli-prod-swedencentral.openai.azure.com": async (
                    request: Request,
                ) => {
                    azureSpeechState.requests.push({
                        url: request.url,
                        body: await request.json(),
                    });
                    return new Response("audio bytes", {
                        headers: { "content-type": "audio/mpeg" },
                    });
                },
            },
            reset: () => {
                azureSpeechState.requests = [];
            },
        },
        geminiSpeech: {
            state: geminiSpeechState,
            handlerMap: {
                "generativelanguage.googleapis.com": async (
                    request: Request,
                ) => {
                    geminiSpeechState.requests.push(await request.json());
                    return Response.json({
                        status: "completed",
                        usage: {
                            total_input_tokens: 5,
                            total_output_tokens: 76,
                            input_tokens_by_modality: [
                                { modality: "text", tokens: 5 },
                            ],
                            output_tokens_by_modality: [
                                { modality: "audio", tokens: 76 },
                            ],
                            total_cached_tokens: 0,
                            total_thought_tokens: 0,
                            total_tool_use_tokens: 0,
                        },
                        steps: [
                            {
                                content: [
                                    {
                                        type: "audio",
                                        mime_type: "audio/wav",
                                        data: btoa("RIFF\0\0\0\0WAVE"),
                                    },
                                ],
                            },
                        ],
                    });
                },
            },
            reset: () => {
                geminiSpeechState.requests = [];
            },
        },
        ovhWhisper: {
            state: ovhWhisperState,
            handlerMap: {
                "oai.endpoints.kepler.ai.cloud.ovh.net": async (
                    request: Request,
                ) => {
                    ovhWhisperState.requests.push(await request.formData());
                    // Trimmed from a live OVH verbose_json answer.
                    return Response.json({
                        text: " The water cycle starts with evaporation.",
                        language: "en",
                        duration: 3.2,
                        usage: { type: "duration", seconds: 4 },
                        words: [],
                        segments: [
                            {
                                id: 1,
                                start: 0,
                                end: 3.2,
                                text: " The water cycle starts with evaporation.",
                            },
                        ],
                    });
                },
            },
            reset: () => {
                ovhWhisperState.requests = [];
            },
        },
        portkeyDirect: {
            state: portkeyState,
            handlerMap: {
                [portkeyHost]: fakeChatProvider,
                // Direct chat providers answer like the Portkey gateway.
                "api.novita.ai": fakeChatProvider,
                "api.openai.com": fakeChatProvider,
                "myceli-prod-eastus.cognitiveservices.azure.com":
                    fakeChatProvider,
            },
            reset: () => {
                portkeyState.requests = [];
                portkeyState.failStatus = null;
            },
        },
        responsesDirect: {
            state: responsesState,
            handlerMap: {
                "openrouter.ai": chatOrResponsesHandler,
                "api.openai.com": chatOrResponsesHandler,
                "myceli-prod-eastus.openai.azure.com": responsesHandler,
                "myceli-prod-eastus-b.openai.azure.com": responsesHandler,
                "api.perplexity.ai": responsesHandler,
                "bedrock-runtime.us-east-1.amazonaws.com": responsesHandler,
                "media.pollinations.ai": async (request: Request) =>
                    (await env.MEDIA.get(
                        new URL(request.url).pathname.slice(1),
                    )) ?? new Response(null, { status: 404 }),
                "dashscope-intl.aliyuncs.com": chatOrResponsesHandler,
            },
            reset: () => {
                responsesState.requests = [];
                responsesState.omitUsage = false;
                responsesState.failStatus = null;
                responsesState.firstEvents = undefined;
                responsesState.dropAfterFirstEvents = undefined;
                responsesState.omitFinalSeparator = undefined;
                responsesState.firstHttpError = undefined;
                responsesState.failResponse = false;
                responsesState.reportMedia = false;
                responsesState.wrongStreamContentType = false;
                responsesState.terminalTypeInEventOnly = false;
            },
        },
        imageBackend: {
            state: {},
            handlerMap: {
                [imageBackendHost]: fakeImageBackendResponse,
            },
            reset: () => {},
        },
        deepInfra: {
            state: deepInfraState,
            handlerMap: {
                [deepInfraHost]: async (request) => {
                    deepInfraState.requests.push(
                        (await request.json()) as Record<string, unknown>,
                    );
                    return Response.json({
                        images: [png1x1Base64],
                        inference_status: { cost: 0.0005, runtime_ms: 100 },
                    });
                },
            },
            reset: () => {
                deepInfraState.requests = [];
            },
        },
        gptImage: {
            state: gptImageState,
            handlerMap: {
                "gpt-reference.test": async () => {
                    gptImageState.imageHostRequests++;
                    return gptImageState.imageHostRequests === 1
                        ? new Response("over capacity", { status: 429 })
                        : new Response(Buffer.from(png1x1Base64, "base64"), {
                              headers: { "content-type": "image/png" },
                          });
                },
                "gpt-dead-reference.test": async () => {
                    gptImageState.imageHostRequests++;
                    return new Response("not found", { status: 404 });
                },
                "content-safety.test": async () =>
                    Response.json({ categoriesAnalysis: [] }),
                "gptimagemain1-resource.cognitiveservices.azure.com":
                    async () => Response.json({ categoriesAnalysis: [] }),
                "myceli-prod-img-2-swedencentral.cognitiveservices.azure.com":
                    async () =>
                        Response.json(
                            { error: { code: "RateLimitReached" } },
                            { status: gptImageState.azureStatus },
                        ),
                "myceli-prod-img-2-eastus2.cognitiveservices.azure.com":
                    async () =>
                        Response.json(
                            { error: { code: "RateLimitReached" } },
                            { status: gptImageState.azureStatus },
                        ),
                "westus3.api.cognitive.microsoft.com": async () =>
                    Response.json(
                        { error: { code: "RateLimitReached" } },
                        { status: gptImageState.azureStatus },
                    ),
                "polandcentral.api.cognitive.microsoft.com": async () =>
                    Response.json(
                        { error: { code: "RateLimitReached" } },
                        { status: gptImageState.azureStatus },
                    ),
                "api.openai.com": async (request) => {
                    gptImageState.openAIRequests.push(
                        request.headers
                            .get("content-type")
                            ?.includes("multipart/form-data")
                            ? Object.fromEntries(await request.formData())
                            : ((await request.json()) as Record<
                                  string,
                                  unknown
                              >),
                    );
                    return Response.json({
                        data: [{ b64_json: png1x1Base64 }],
                        usage: {
                            input_tokens: 10,
                            output_tokens: 20,
                            input_tokens_details: {
                                text_tokens: 10,
                                image_tokens: 0,
                            },
                        },
                    });
                },
            },
            reset: () => {
                gptImageState.azureStatus = 429;
                gptImageState.openAIRequests = [];
                gptImageState.imageHostRequests = 0;
            },
        },
        replicate: {
            state: replicateState,
            handlerMap: {
                [replicateHost]: (request) =>
                    fakeReplicateFluxResponse(request, replicateState),
                [replicateDeliveryHost]: async () =>
                    new Response(Buffer.from(png1x1Base64, "base64"), {
                        headers: { "content-type": "image/jpeg" },
                    }),
            },
            reset: () => {
                replicateState.requests = [];
            },
        },
        vcr: createMockVcr({
            originalFetch: fakeUpstreamFetch,
            hosts: [{ name: "portkey", host: portkeyHost }],
            snapshotServerUrl,
            mode: env.TEST_VCR_MODE,
        }),
    });
}

async function fakeReplicateFluxResponse(
    request: Request,
    state: {
        requests: Array<{
            body: Record<string, unknown>;
            headers: Record<string, string>;
            url: string;
        }>;
    },
) {
    const body = (await request.json()) as Record<string, unknown>;
    state.requests.push({
        body,
        headers: Object.fromEntries(request.headers.entries()),
        url: request.url,
    });

    return Response.json(
        {
            id: "flux-prediction",
            status: "succeeded",
            output: ["https://replicate.delivery/flux-output.jpg"],
            metrics: { predict_time: 0.5 },
        },
        { status: 201 },
    );
}

async function fakeUpstreamFetch(input: RequestInfo | URL) {
    const request = new Request(input);
    const url = new URL(request.url);

    if (url.host === new URL(env.PORTKEY_GATEWAY_URL).host) {
        return fakePortkeyResponse(request);
    }

    throw new Error(`Unexpected upstream request: ${request.url}`);
}

async function fakeImageBackendResponse(request: Request) {
    const body = (await request.json()) as {
        height?: number;
        prompts?: string[];
    };
    const prompt = body.prompts?.[0] || "";
    if (prompt.includes("detail string")) {
        return Response.json({ detail: "prompt is too long" }, { status: 422 });
    }
    if (prompt.includes("plain upstream 400")) {
        return Response.json(
            { message: "missing provider key" },
            { status: 400 },
        );
    }
    if (prompt.includes("empty body 400")) {
        return new Response("", { status: 400 });
    }

    if (body.height && body.height < 256) {
        return Response.json(
            {
                detail: [
                    {
                        type: "greater_than_equal",
                        loc: ["body", "height"],
                        msg: "Input should be greater than or equal to 256",
                        input: body.height,
                        ctx: { ge: 256 },
                    },
                ],
            },
            { status: 422 },
        );
    }

    return Response.json([
        {
            image: gpuJpeg1x1Base64,
            isMature: false,
            isChild: false,
        },
    ]);
}

async function fakePortkeyResponse(request: Request) {
    const body = (await request.json()) as {
        messages?: Array<{ content?: unknown }>;
        model?: string;
        stream?: boolean;
    };
    const model = body.model || "openai/gpt-5-nano";
    const prompt =
        body.messages?.map((m) => contentToText(m.content)).join("\n") || "";
    const reportedModel = prompt.includes("provider model mismatch")
        ? "provider-model-version"
        : model;

    if (prompt.includes("caller-list fail") && prompt.includes(model)) {
        return Response.json(
            { error: { message: "upstream unavailable" } },
            { status: 503 },
        );
    }

    if (body.stream) {
        const streamEvent = {
            id: "chatcmpl_vcr_stream",
            object: "chat.completion.chunk",
            model: reportedModel,
            choices: [
                {
                    index: 0,
                    delta: { content: "snapshot stream" },
                    finish_reason: null,
                },
            ],
        };
        const usageEvent = {
            ...streamEvent,
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 7,
                completion_tokens: 3,
                total_tokens: 10,
            },
        };
        const usageChunk = prompt.includes("vcr missing chat stream usage")
            ? ""
            : `data: ${JSON.stringify(usageEvent)}\n\n`;
        const invalidUsageChunk = prompt.includes(
            "vcr invalid usage after valid usage",
        )
            ? `data: ${JSON.stringify({ ...usageEvent, usage: { prompt_tokens: 7 } })}\n\n`
            : "";
        const earlyUsageChunk = prompt.includes("vcr early usage")
            ? `data: ${JSON.stringify({
                  ...streamEvent,
                  usage: prompt.includes("partial")
                      ? { prompt_tokens: 7 }
                      : {
                            prompt_tokens: 7,
                            completion_tokens: 0,
                            total_tokens: 7,
                        },
              })}\n\n`
            : "";
        const costTrailer = prompt.includes("vcr cost-only usage trailer")
            ? 'data: {"choices":[],"usage":{"cost_usd":"0.00010310","prompt_tokens_details":{"cached_tokens":0}}}\n\n'
            : "";
        return new Response(
            `${earlyUsageChunk}data: ${JSON.stringify(streamEvent)}\n\n${usageChunk}${invalidUsageChunk}${costTrailer}data: [DONE]\n\n`,
            {
                headers: {
                    "content-type": "text/event-stream; charset=utf-8",
                },
            },
        );
    }

    const audioData = Buffer.from("snapshot audio bytes").toString("base64");
    const cases = [
        {
            matches: prompt.includes("vcr simple text"),
            content: "snapshot text response",
            promptTokens: 6,
            completionTokens: 4,
        },
        {
            matches: prompt.includes("vcr post text"),
            content: "snapshot post text response",
            promptTokens: 8,
            completionTokens: 5,
        },
        {
            matches: prompt.includes("vcr empty text"),
            content: "",
            promptTokens: 5,
            completionTokens: 0,
            finishReason: "content_filter",
        },
        {
            matches: prompt.includes("vcr slash/inside"),
            content: "snapshot slash response",
            promptTokens: 9,
            completionTokens: 4,
        },
        {
            matches: prompt.includes("vcr citations text"),
            content: "snapshot cited response",
            promptTokens: 9,
            completionTokens: 2,
            citations: ["https://example.test/source"],
        },
        {
            matches: prompt.includes("vcr moderated text"),
            content: "snapshot moderated response",
            promptTokens: 6,
            completionTokens: 4,
            promptFilterResults: [
                {
                    prompt_index: 0,
                    content_filter_results: {
                        hate: { filtered: false, severity: "safe" },
                        sexual: { filtered: false, severity: "safe" },
                    },
                },
            ],
            completionFilterResults: {
                violence: { filtered: false, severity: "medium" },
            },
        },
    ];
    const selectedCase = cases.find((candidate) => candidate.matches);
    const isAudio =
        model === "openai/gpt-audio-mini" || prompt.includes("vcr audio text");

    if (prompt.includes("vcr response extensions")) {
        return Response.json({
            provider_response_option: { trace: "kept" },
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "first" },
                    finish_reason: "stop",
                    provider_choice_option: "first-kept",
                },
                {
                    index: 1,
                    message: { role: "assistant", content: "second" },
                    finish_reason: "stop",
                    provider_choice_option: "second-kept",
                },
            ],
            usage: {
                prompt_tokens: 4,
                completion_tokens: 2,
                total_tokens: 6,
                provider_usage_option: { cached: 1 },
                search_context_size: "low",
                cost: { total_cost: 0.000006 },
                payg_credits_charged: 0.0001,
                payg_ledger_entry: { balance_after: 38.9 },
            },
        });
    }

    if (isAudio) {
        return Response.json(
            {
                id: "chatcmpl_vcr",
                object: "chat.completion",
                created: 1,
                model,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            audio: { data: audioData },
                        },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 11,
                    completion_tokens: 4,
                    total_tokens: 15,
                    completion_tokens_details: {
                        audio_tokens: 4,
                    },
                },
            },
            { headers: usageHeaders({}) },
        );
    }

    return Response.json(
        {
            id: "chatcmpl_vcr",
            object: "chat.completion",
            created: 1,
            model: reportedModel,
            citations: selectedCase?.citations,
            prompt_filter_results: selectedCase?.promptFilterResults,
            choices: [
                {
                    index: 0,
                    message: {
                        role: "assistant",
                        content: selectedCase?.content ?? "snapshot response",
                    },
                    finish_reason: selectedCase?.finishReason || "stop",
                    content_filter_results:
                        selectedCase?.completionFilterResults,
                },
            ],
            ...(prompt.includes("vcr missing chat usage")
                ? {}
                : {
                      usage: {
                          prompt_tokens: selectedCase?.promptTokens || 7,
                          completion_tokens:
                              selectedCase?.completionTokens || 3,
                          total_tokens:
                              (selectedCase?.promptTokens || 7) +
                              (selectedCase?.completionTokens || 3),
                      },
                  }),
        },
        { headers: usageHeaders({}) },
    );
}

function contentToText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return String(content || "");
    return content
        .map((part) => {
            if (
                typeof part === "object" &&
                part &&
                "text" in part &&
                typeof part.text === "string"
            ) {
                return part.text;
            }
            return "";
        })
        .join("\n");
}

function usageHeaders(headers: Record<string, string>) {
    return {
        "content-type": "application/json; charset=utf-8",
        ...headers,
    };
}

async function fetchWorker(
    path: string,
    init: RequestInit,
    bindings = withInlineGenerationCoordinator(env),
) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        bindings,
        ctx,
    );

    return {
        response,
        wait: () => waitOnExecutionContext(ctx),
    };
}

test("media caller-lists share their native cache without colliding with a single model", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const prompt = `media caller-list ${crypto.randomUUID()}`;
    const model = "pruna,flux";
    for (const protocol of ["responses", "chat/completions"]) {
        const result = await fetchWorker(`/v1/${protocol}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model,
                ...(protocol === "responses"
                    ? { input: prompt }
                    : { messages: [{ role: "user", content: prompt }] }),
            }),
        });
        const body = await result.response.text();
        await result.wait();
        expect(result.response.status, body).toBe(200);
        expect(body).toContain("![Image]");
    }
    const native = await fetchWorker(
        `/image/${encodeURIComponent(prompt)}?model=${model}`,
        { headers: { authorization: `Bearer ${key}` } },
    );
    await native.response.arrayBuffer();
    await native.wait();
    expect(native.response.status).toBe(200);
    expect(native.response.headers.get("X-Cache")).toBe("HIT");
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
    const single = await fetchWorker(
        `/image/${encodeURIComponent(prompt)}?model=pruna`,
        { headers: { authorization: `Bearer ${key}` } },
    );
    await single.response.arrayBuffer();
    await single.wait();
    expect(single.response.status).toBe(200);
    expect(mocks.deepInfra.state.requests).toHaveLength(2);
});

test("media protocol envelopes report the serving caller alternative", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "gptImage", "deepInfra");
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    for (const protocol of ["responses", "chat/completions"]) {
        const prompt = `caller model envelope ${crypto.randomUUID()}`;
        const result = await fetchWorker(`/v1/${protocol}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${key}`,
            },
            body: JSON.stringify({
                model: "gpt-image-2,pruna",
                ...(protocol === "responses"
                    ? { input: prompt }
                    : { messages: [{ role: "user", content: prompt }] }),
            }),
        });
        expect(result.response.status).toBe(200);
        const body = (await result.response.json()) as { model: string };
        expect(result.response.headers.get("x-fallback-target")).toBe(
            "config.targets[1]",
        );
        expect(body.model).toBe(result.response.headers.get("x-model-used"));
        await result.wait();
    }
});

test("media Responses and Chat share native generation, cache and one debit", async ({
    mocks,
}) => {
    // Today's Quest backup budget is spent, so DeepInfra charges Paid.
    await recordQuestBackupSpend(drizzle(env.DB), QUEST_BACKUP_DAILY_CAP);
    await mocks.enable("tinybird", "deepInfra");
    const { key, userId } = await createTestApiKey({
        // DeepInfra is the only available route in this scenario.
        user: { tierBalance: 100, packBalance: 0.01 },
    });
    const before = await getUserBalance(drizzle(env.DB), userId);
    const prompt = `media wrapper 100% literal %2F ${crypto.randomUUID()}`;
    const bindings = withInlineGenerationCoordinator(env);
    const results = await Promise.all(
        ["responses", "chat/completions"].map((protocol) =>
            fetchWorker(
                `/v1/${protocol}`,
                {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "flux",
                        stream: protocol === "chat/completions",
                        ...(protocol === "responses"
                            ? { input: prompt }
                            : {
                                  messages: [
                                      { role: "system", content: "ignored" },
                                      { role: "user", content: prompt },
                                  ],
                              }),
                    }),
                },
                bindings,
            ),
        ),
    );
    for (const { response } of results)
        expect(response.status, await response.clone().text()).toBe(200);
    const responseJson = (await results[0].response.json()) as {
        usage: unknown;
        output: { content: { text: string }[] }[];
    };
    const markdown = responseJson.output[0].content[0].text;
    expect(responseJson.usage).toBeNull();
    expect(markdown).toMatch(/^!\[Image\]\(https:\/\/media\./);
    const chatStream = await results[1].response.text();
    expect(results[0].response.headers.get("content-type")).toContain(
        "application/json",
    );
    expect(results[1].response.headers.get("content-type")).toContain(
        "text/event-stream",
    );
    expect(chatStream).toContain(JSON.stringify(markdown));
    expect(chatStream).toContain("data: [DONE]");
    expect(chatStream).not.toContain("usage_missing");
    await Promise.all(results.map(({ wait }) => wait()));
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
    expect(mocks.deepInfra.state.requests[0]).toMatchObject({ prompt });
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.find((event) => event.isBilledUsage),
    ).toMatchObject({
        modelRequested: "flux",
        resolvedModelRequested: "black-forest-labs/flux.1-schnell",
    });
    const after = await getUserBalance(drizzle(env.DB), userId);
    expect(after.tierBalance).toBe(before.tierBalance);
    expect(after.packBalance).toBeLessThan(before.packBalance);
    for (const protocol of ["responses", "chat/completions"]) {
        const repeated = await fetchWorker(
            `/v1/${protocol}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "black-forest-labs/flux.1-schnell",
                    ...(protocol === "responses"
                        ? { input: prompt }
                        : { messages: [{ role: "user", content: prompt }] }),
                }),
            },
            bindings,
        );
        expect(repeated.response.status).toBe(200);
        expect(repeated.response.headers.get("X-Cache")).toBe("HIT");
        expect(repeated.response.headers.get("Link")).toBe(
            results[0].response.headers.get("Link"),
        );
        await repeated.response.text();
        await repeated.wait();
    }
    const cached = await fetchWorker(
        `/image/${encodeURIComponent(prompt)}?model=black-forest-labs/flux.1-schnell`,
        { headers: { authorization: `Bearer ${key}` } },
        bindings,
    );
    expect(cached.response.status).toBe(200);
    expect(cached.response.headers.get("Link")).toBe(
        results[0].response.headers.get("Link"),
    );
    await cached.response.arrayBuffer();
    await cached.wait();
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
    expect((await getUserBalance(drizzle(env.DB), userId)).tierBalance).toBe(
        after.tierBalance,
    );
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
});

test("media text protocols reject invalid prompts and attachments before generation", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({ user: { tierBalance: 100 } });
    for (const protocol of ["responses", "chat/completions"]) {
        for (const messages of [
            [{ role: "assistant", content: "no user prompt" }],
            ...[".", "..", "\ud800", "\udc00"].map((content) => [
                { role: "user", content },
            ]),
            [
                {
                    role: "user",
                    content: [
                        {
                            type:
                                protocol === "responses"
                                    ? "input_image"
                                    : "image_url",
                            image_url:
                                protocol === "responses"
                                    ? "https://example.com/image.png"
                                    : { url: "https://example.com/image.png" },
                        },
                    ],
                },
            ],
        ]) {
            const { response, wait } = await fetchWorker(`/v1/${protocol}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "flux",
                    [protocol === "responses" ? "input" : "messages"]: messages,
                }),
            });
            expect(response.status, await response.clone().text()).toBe(400);
            await response.text();
            await wait();
        }
    }
    expect(mocks.deepInfra.state.requests).toHaveLength(0);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
});

test("media text protocols share one edit generation with native edits", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const image = `data:image/png;base64,${png1x1Base64}`;
    const prompt = `edit wrapper ${crypto.randomUUID()}`;
    const bindings = withInlineGenerationCoordinator(env);
    const native = await fetchWorker(
        "/v1/images/edits",
        {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "prunaai/p-image-edit",
                prompt,
                image,
            }),
        },
        bindings,
    );
    expect(native.response.status, await native.response.clone().text()).toBe(
        200,
    );
    await native.wait();
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
    const request = (protocol: string, model: string) =>
        fetchWorker(
            `/v1/${protocol}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model,
                    [protocol === "responses" ? "input" : "messages"]: [
                        {
                            role: "user",
                            content: [
                                {
                                    type:
                                        protocol === "responses"
                                            ? "input_text"
                                            : "text",
                                    text: prompt,
                                },
                                protocol === "responses"
                                    ? { type: "input_image", image_url: image }
                                    : {
                                          type: "image_url",
                                          image_url: { url: image },
                                      },
                            ],
                        },
                    ],
                }),
            },
            bindings,
        );
    const results = await Promise.all(
        ["responses", "chat/completions"].map((protocol) =>
            request(protocol, "prunaai/p-image-edit"),
        ),
    );
    for (const { response } of results)
        expect(response.status, await response.clone().text()).toBe(200);
    const chat = (await results[1].response.json()) as {
        choices: { message: { content: string } }[];
    };
    expect(chat.choices[0].message.content).toMatch(
        /^!\[Image\]\(https:\/\/media\./,
    );
    await Promise.all(results.map(({ wait }) => wait()));
    // All three entry points hash the same edit body, so the native
    // generation serves both text protocols from the cache.
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
    expect(mocks.deepInfra.state.requests[0]).toMatchObject({
        prompt,
        images: [image],
    });
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.find((event) => event.isBilledUsage),
    ).toMatchObject({ modelRequested: "prunaai/p-image-edit" });

    // A text-input-only media model rejects images before any generation.
    const { response, wait } = await request("chat/completions", "flux");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("does not accept image input");
    await wait();
    expect(mocks.deepInfra.state.requests).toHaveLength(1);
});

test("a media list checks image input on the first model the key may use", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({
        allowedModels: ["black-forest-labs/flux.1-schnell"],
        user: { packBalance: 100 },
    });
    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        },
        body: JSON.stringify({
            model: "prunaai/p-image-edit,black-forest-labs/flux.1-schnell",
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "make the sky purple" },
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:image/png;base64,${png1x1Base64}`,
                            },
                        },
                    ],
                },
            ],
        }),
    });

    // The key skips the edit model, and the model that remains is text-only.
    expect(response.status, await response.clone().text()).toBe(400);
    const { error } = (await response.json()) as { error: { message: string } };
    expect(error.message).toContain(
        'Model "black-forest-labs/flux.1-schnell" does not accept image input',
    );
    await wait();
    expect(mocks.deepInfra.state.requests).toHaveLength(0);
});

test("native image edits reject a text-only model instead of dropping the image", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const { response, wait } = await fetchWorker("/v1/images/edits", {
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        },
        body: JSON.stringify({
            model: "black-forest-labs/flux.1-schnell",
            prompt: "make the sky purple",
            image: `data:image/png;base64,${png1x1Base64}`,
        }),
    });

    // The model declares text-only input, so a successful response would be an
    // unrelated generation with the source image silently dropped.
    expect(response.status, await response.clone().text()).toBe(400);
    expect(await response.text()).toContain("does not accept image input");
    await wait();
    expect(mocks.deepInfra.state.requests).toHaveLength(0);
});

test("media Responses rejects invalid string input before generation", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({ user: { tierBalance: 100 } });
    for (const input of [".", "..", "\ud800", "\udc00"]) {
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ model: "flux", input }),
        });
        expect(response.status, await response.clone().text()).toBe(400);
        expect(await response.text()).toContain("Media prompt");
        await wait();
    }
    expect(mocks.deepInfra.state.requests).toHaveLength(0);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
});

test("media model permissions apply on both text protocols", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { key } = await createTestApiKey({
        allowedModels: ["openai/gpt-5-nano"],
        user: { tierBalance: 100 },
    });
    for (const path of ["/v1/responses", "/v1/chat/completions"]) {
        const { response, wait } = await fetchWorker(path, {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "flux",
                ...(path === "/v1/responses"
                    ? { input: "denied" }
                    : { messages: [{ role: "user", content: "denied" }] }),
            }),
        });
        expect(response.status).toBe(403);
        await response.text();
        await wait();
    }
    expect(mocks.deepInfra.state.requests).toHaveLength(0);
});

test("media audio uses native speech billing and preserves literal text", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "elevenLabs");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        ELEVENLABS_API_KEY: "elevenlabs-test-key",
    });
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const prompt = `100% literal %2F ${crypto.randomUUID()}`;
    const before = await getUserBalance(drizzle(env.DB), userId);
    let link: string | null = null;
    for (const protocol of ["responses", "chat/completions"]) {
        const { response, wait } = await fetchWorker(
            `/v1/${protocol}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenlabs/eleven-v3",
                    ...(protocol === "responses"
                        ? { input: prompt, stream: true }
                        : { messages: [{ role: "user", content: prompt }] }),
                }),
            },
            bindings,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        const body = await response.text();
        expect(body).toContain("[Audio](https://media.");
        expect(body).not.toContain("![Audio]");
        if (link) expect(response.headers.get("Link")).toBe(link);
        link = response.headers.get("Link");
        await wait();
    }
    expect(mocks.elevenLabs.state.requests).toHaveLength(1);
    expect(mocks.elevenLabs.state.requests[0]).toMatchObject({ text: prompt });
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        eventType: "generate.audio",
        requestPath: "/v1/responses",
        tokenCountCompletionAudio: prompt.length,
    });
    expect(
        (await getUserBalance(drizzle(env.DB), userId)).packBalance,
    ).toBeLessThan(before.packBalance);
});

test("speech without a model, or with the tts alias, uses free OpenAI TTS", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "azureSpeech");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        AZURE_MYCELI_PROD_SWEDEN_API_KEY: "azure-speech-test-key",
    });
    // quest-only: a paid-only model would answer 402.
    const { key } = await createTestApiKey({ user: { tierBalance: 100 } });
    const speech = (body: Record<string, unknown>): RequestInit => ({
        method: "POST",
        headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });
    const requests: Array<[string, RequestInit]> = [
        [
            `/audio/${encodeURIComponent(`no model ${crypto.randomUUID()}`)}`,
            { headers: { authorization: `Bearer ${key}` } },
        ],
        [
            "/v1/audio/speech",
            speech({
                input: `no model ${crypto.randomUUID()}`,
                voice: "alloy",
            }),
        ],
        [
            "/v1/audio/speech",
            speech({
                model: "tts",
                input: `tts alias ${crypto.randomUUID()}`,
                voice: "alloy",
            }),
        ],
    ];
    for (const [path, init] of requests) {
        const { response, wait } = await fetchWorker(path, init, bindings);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(response.headers.get("x-model-used")).toBe("openai/tts-1");
        await response.arrayBuffer();
        await wait();
    }
    expect(mocks.azureSpeech.state.requests).toHaveLength(3);
    for (const request of mocks.azureSpeech.state.requests) {
        expect(request.url).toContain("/deployments/tts/audio/speech");
        expect(request.body).toMatchObject({ model: "tts-1" });
    }
});

test("multipart Gemini speech without a format defaults to wav", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "geminiSpeech");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        GEMINI_API_KEY: "gemini-test-key",
    });
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const form = new FormData();
    form.append("model", "google/gemini-3.8-flash-tts");
    form.append("input", `multipart gemini ${crypto.randomUUID()}`);

    const { response, wait } = await fetchWorker(
        "/v1/audio/speech",
        {
            method: "POST",
            headers: { authorization: `Bearer ${key}` },
            body: form,
        },
        bindings,
    );

    // The form path used to assume mp3, which Gemini cannot produce: 400.
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/wav");
    await response.arrayBuffer();
    await wait();
    expect(mocks.geminiSpeech.state.requests).toHaveLength(1);
});

test("whisper srt cues are the segments OVH is asked for", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "ovhWhisper");
    const bindings = withInlineGenerationCoordinator({
        ...env,
        OVHCLOUD_API_KEY: "ovh-test-key",
    });
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const form = new FormData();
    // Unique bytes so the transcription cache cannot answer instead.
    form.append("file", new File([crypto.randomUUID()], "clip.wav"));
    form.append("model", "whisper-1");
    form.append("response_format", "srt");

    const { response, wait } = await fetchWorker(
        "/v1/audio/transcriptions",
        {
            method: "POST",
            headers: { authorization: `Bearer ${key}` },
            body: form,
        },
        bindings,
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.text()).toBe(
        "1\n00:00:00,000 --> 00:00:03,200\nThe water cycle starts with evaporation.\n",
    );
    await wait();
    // OVH answers segments: [] unless segment timings are requested (#13552).
    expect(
        mocks.ovhWhisper.state.requests[0].getAll("timestamp_granularities[]"),
    ).toEqual(["word", "segment"]);
});

test("chat completions use local text generation with VCR-backed Portkey", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vcr");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr chat json" }],
        }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        choices: [
            {
                message: {
                    content: "snapshot response",
                },
            },
        ],
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        responseStatus: 200,
        modelRequested: "openai/gpt-5-nano",
        tokenCountPromptText: 7,
        tokenCountCompletionText: 3,
        isBilledUsage: true,
    });
    // Non-adjustment model → the Map columns must be absent from the payload so
    // ClickHouse's DEFAULT map() fills them (removeUnset dropped the undefineds).
    expect(mocks.tinybird.state.events[0]).not.toHaveProperty(
        "adjustmentCosts",
    );
    expect(mocks.tinybird.state.events[0]).not.toHaveProperty(
        "adjustmentUnits",
    );
});

test("seed -1 regenerates identical chat requests through the coordinator", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const init = {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "stepfun/step-3.7-flash",
            messages: [
                { role: "user", content: "vcr random seed regeneration" },
            ],
            seed: -1,
        }),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
        const { response, wait } = await fetchWorker(
            "/v1/chat/completions",
            init,
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("X-Cache")).toBe("MISS");
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        await response.json();
        await wait();
    }

    expect(mocks.portkeyDirect.state.requests).toHaveLength(2);
    for (const { seed } of mocks.portkeyDirect.state.requests) {
        expect(Number.isInteger(seed)).toBe(true);
        expect(seed).toBeGreaterThanOrEqual(0);
        expect(seed).toBeLessThanOrEqual(2147483647);
    }
    expect(mocks.tinybird.state.events).toHaveLength(2);
    for (const event of mocks.tinybird.state.events) {
        expect(event).toMatchObject({
            eventType: "generate.text",
            responseStatus: 200,
            isBilledUsage: true,
        });
    }
});

test("chat completions reject a successful envelope without usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr missing chat usage" }],
        }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
        error: {
            code: "BAD_GATEWAY",
            message: expect.stringContaining("omitted usage"),
        },
    });
    await wait();

    expect(mocks.portkeyDirect.state.requests).toHaveLength(2);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    for (const event of mocks.tinybird.state.events) {
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
        });
    }
});

test("chat completions forward a 28 MiB inline-image request", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}`,
                            },
                        },
                    ],
                },
            ],
        }),
    });

    expect(response.status).toBe(200);
    await response.text();
    await wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
});

test("chat streaming without usage fails closed and remains unbilled", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const caller = await createTestApiKey({
        name: "missing-chat-stream-usage",
        user: { packBalance: 100 },
    });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            stream: true,
            messages: [
                { role: "user", content: "vcr missing chat stream usage" },
            ],
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain('"code":"usage_missing"');
    expect(stream).not.toContain("[DONE]");
    await wait();

    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "usage_missing",
    });
    expect(mocks.tinybird.state.errorEvents).toHaveLength(1);
    expect(mocks.tinybird.state.errorEvents[0]).toMatchObject({
        status: 502,
        upstream_status: 200,
        error_code: "usage_missing",
    });
    expect(mocks.tinybird.state.errorEvents[0]).not.toHaveProperty(
        "upstream_body",
    );
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test.for(["/v1/chat/completions", "/v1/responses"])(
    "%s does not bill valid usage followed by a stream validation error",
    async (path, { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
        const caller = await createTestApiKey({
            name: "invalid-usage-after-valid-usage",
            user: { packBalance: 100 },
        });
        const db = drizzle(env.DB);
        const balanceBefore = await getUserBalance(db, caller.userId);
        const prompt = "vcr invalid usage after valid usage";
        const { response, wait } = await fetchWorker(path, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                stream: true,
                ...(path === "/v1/responses"
                    ? { model: "qwen/qwen3.8-flash", input: prompt }
                    : {
                          model: "openai/gpt-5-nano",
                          messages: [{ role: "user", content: prompt }],
                      }),
            }),
        });

        expect(response.status).toBe(200);
        const stream = await response.text();
        expect(stream).toContain('"total_tokens":');
        expect(stream).toContain('"code":"usage_missing"');
        expect(stream).not.toContain("[DONE]");
        await wait();

        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
            totalPrice: 0,
            errorResponseCode: "usage_missing",
        });
        expect(mocks.tinybird.state.events[0].totalCost).toBeGreaterThan(0);
        expect(mocks.tinybird.state.errorEvents).toHaveLength(1);
        expect(mocks.tinybird.state.errorEvents[0]).toMatchObject({
            status: 502,
            upstream_status: 200,
            error_code: "usage_missing",
        });
        expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
    },
);

test.for(["partial", "valid"])(
    "chat bills final usage after %s early usage",
    async (kind, { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect");
        const caller = await createTestApiKey({ user: { packBalance: 100 } });
        const db = drizzle(env.DB);
        const balanceBefore = await getUserBalance(db, caller.userId);
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model: "openai/gpt-5-nano",
                stream: true,
                messages: [
                    { role: "user", content: `vcr early usage ${kind}` },
                ],
            }),
        });

        expect(response.status).toBe(200);
        const stream = await response.text();
        expect(stream).toContain("[DONE]");
        expect(stream).not.toContain("usage_missing");
        await wait();
        expect(mocks.tinybird.state.events).toHaveLength(1);
        const event = mocks.tinybird.state.events[0];
        expect(event).toMatchObject({
            responseStatus: 200,
            isBilledUsage: true,
            tokenCountPromptText: 7,
            tokenCountCompletionText: 3,
        });
        expect(event.totalPrice).toBeGreaterThan(0);
        expect(mocks.tinybird.state.errorEvents).toHaveLength(0);
        const balanceAfter = await getUserBalance(db, caller.userId);
        expect(
            balanceBefore.packBalance - balanceAfter.packBalance,
        ).toBeCloseTo(event.totalPrice, 12);
    },
);

test("chat bills token usage once when a provider appends cost-only metadata", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const caller = await createTestApiKey({ user: { packBalance: 100 } });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);
    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            stream: true,
            messages: [
                { role: "user", content: "vcr cost-only usage trailer" },
            ],
        }),
    });
    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("[DONE]");
    expect(stream).not.toContain("usage_missing");
    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.errorEvents).toHaveLength(0);
    const event = mocks.tinybird.state.events[0];
    expect(event).toMatchObject({
        responseStatus: 200,
        isBilledUsage: true,
        tokenCountPromptText: 7,
        tokenCountCompletionText: 3,
    });
    expect(event.totalPrice).toBeGreaterThan(0);
    const balanceAfter = await getUserBalance(db, caller.userId);
    expect(balanceBefore.packBalance - balanceAfter.packBalance).toBeCloseTo(
        event.totalPrice,
        12,
    );
});

test("Chat uses a native Responses target and preserves billing usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5.6-luna",
            messages: [{ role: "user", content: "native Responses via Chat" }],
        }),
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-model-used")).toBe("openai/gpt-5.6-luna");
    await expect(response.json()).resolves.toMatchObject({
        object: "chat.completion",
        choices: [
            {
                message: { role: "assistant", content: "direct response" },
                finish_reason: "stop",
            },
        ],
        usage: {
            prompt_tokens: 12,
            prompt_tokens_details: {
                cached_tokens: 2,
                cache_write_tokens: 1,
            },
            completion_tokens: 7,
            completion_tokens_details: { reasoning_tokens: 3 },
            total_tokens: 19,
        },
    });
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.responsesDirect.state.requests[0]).toMatchObject({
        body: {
            model: "gpt-5.6-luna",
            // Azure gets a stream so its headers arrive before Cloudflare's
            // ~125 s cutoff; the caller still receives JSON.
            stream: true,
            store: false,
            input: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_text",
                            text: "native Responses via Chat",
                        },
                    ],
                },
            ],
        },
        headers: { "api-key": "azure-test-key" },
    });
    expect(mocks.responsesDirect.state.requests[0].body).not.toHaveProperty(
        "messages",
    );
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "openai/gpt-5.6-luna",
        modelUsed: "openai/gpt-5.6-luna",
        tokenCountPromptText: 9,
        tokenCountPromptCached: 2,
        tokenCountPromptCacheWrite: 1,
        tokenCountCompletionText: 4,
        tokenCountCompletionReasoning: 3,
        isBilledUsage: true,
    });
});

test.for(
    [
        "openai/gpt-6.2-sol",
        "openai/gpt-6.2-astra",
        "openai/gpt-6.3-astra",
    ].flatMap((model) =>
        ["max_tokens", "max_completion_tokens", "max_output_tokens"].map(
            (field) => ({ model, field }),
        ),
    ),
)(
    "applies the Azure output minimum before dispatch for $model ($field)",
    async ({ model, field }, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const responses = field === "max_output_tokens";
        const path = responses ? "/v1/responses" : "/v1/chat/completions";
        const post = async (
            limits: Record<string, number>,
            stream: boolean,
        ) => {
            const prompt = crypto.randomUUID();
            const { response, wait } = await fetchWorker(path, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${key}`,
                },
                body: JSON.stringify({
                    model,
                    stream,
                    ...limits,
                    ...(responses
                        ? { input: prompt }
                        : { messages: [{ role: "user", content: prompt }] }),
                }),
            });
            const text = await response.text();
            await wait();
            return { status: response.status, text };
        };
        const { requests } = mocks.responsesDirect.state;
        const invalid = await post({ [field]: 0 }, false);
        expect(invalid.status).toBe(400);
        expect(requests).toHaveLength(0);
        expect(
            (await getUserBalance(drizzle(env.DB), userId)).packBalance,
        ).toBe(100);

        expect(
            mocks.tinybird.state.events.some((event) => event.isBilledUsage),
        ).toBe(false);
        mocks.responsesDirect.state.failResponse = "unavailable";
        const retry = await post({ [field]: 1 }, false);
        expect(retry.status, retry.text.slice(0, 200)).toBe(200);
        const deployment = model.slice("openai/".length);
        expect(
            requests.map(({ body }) => [body.model, body.max_output_tokens]),
        ).toEqual([
            [deployment, 16],
            [`global.openai.${deployment}`, 16],
        ]);
        mocks.responsesDirect.state.failResponse = false;

        for (const [limit, stream, expected] of [
            [1, false, 16],
            [15, true, 16],
            [16, false, 16],
            [32, true, 32],
        ] as const) {
            const { status, text } = await post({ [field]: limit }, stream);
            expect(status, text.slice(0, 200)).toBe(200);
            expect(requests.at(-1)?.body.max_output_tokens).toBe(expected);
        }
        if (field === "max_tokens") {
            // Chat normalizes max_tokens first when both limits are supplied.
            const both = await post(
                { max_tokens: 15, max_completion_tokens: 32 },
                false,
            );
            expect(both.status).toBe(200);
            expect(requests.at(-1)?.body.max_output_tokens).toBe(16);
        }
        expect((await post({}, false)).status).toBe(200);
        expect(requests.at(-1)?.body.max_output_tokens).toBeUndefined();
        expect(requests).toHaveLength(field === "max_tokens" ? 8 : 7);

        expect(
            await env.DB.prepare("SELECT id FROM wallet_hold WHERE user_id = ?")
                .bind(userId)
                .first(),
        ).toBeNull();
    },
);

test.for([
    { model: "openai/gpt-6-astra", questAccess: true },
    { model: "openai/gpt-6.2-astra", questAccess: true },
    { model: "openai/gpt-6.3-astra", questAccess: true },
    { model: "openai/gpt-6.2-sol", questAccess: true },
    { model: "openai/gpt-5-nano", questAccess: false },
])(
    "Quest-only Chat access for $model is $questAccess",
    async ({ model, questAccess }, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const caller = await createTestApiKey({
            user: { tierBalance: 100, packBalance: 0 },
        });
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: crypto.randomUUID() }],
            }),
        });

        const body = await response.text();
        expect(response.status, body).toBe(200);
        await wait();

        const balance = await getUserBalance(drizzle(env.DB), caller.userId);
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(balance.packBalance).toBe(0);
        if (questAccess) {
            expect(body).toContain("direct response");
            expect(mocks.responsesDirect.state.requests).toHaveLength(1);
            expect(billed).toHaveLength(1);
            expect(billed[0].modelUsed).toBe(model);
            expect(balance.tierBalance).toBeLessThan(100);
            expect(balance.tierBalance).toBeCloseTo(
                100 - billed[0].totalPrice,
                8,
            );
        } else {
            expect(body).toMatch(/This model uses the paid balance only/);
            expect(mocks.responsesDirect.state.requests).toHaveLength(0);
            expect(billed).toHaveLength(0);
            expect(balance.tierBalance).toBe(100);
        }
    },
);

test("large Responses keep the 32 MiB inline boundary and reject invalid uploads before dispatch", async ({
    mocks,
    paidApiKey,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const image = `data:image/png;base64,${png1x1Base64}`;
    const post = async (url: string, size: number, authenticated = true) => {
        const json = JSON.stringify({
            model: "openai/gpt-6.3-astra",
            input: [
                {
                    role: "user",
                    content: [{ type: "input_image", image_url: url }],
                },
            ],
        });
        const body = new Blob([json, " ".repeat(size - json.length)]);
        const result = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "content-length": String(size),
                ...(authenticated && { authorization: `Bearer ${paidApiKey}` }),
            },
            body: body.stream(),
        });
        await result.response.text();
        await result.wait();
        return result.response.status;
    };
    const limit = 32 * 1024 * 1024;
    expect(await post(image, limit)).toBe(200);
    expect(mocks.responsesDirect.state.requests[0].body.input).toMatchObject([
        { content: [{ image_url: image }] },
    ]);
    expect(await post(image, limit + 1, false)).toBe(401);
    expect(await post("data:text/html;base64,YQ==", limit + 1)).toBe(400);
    expect(
        await post(
            `data:image/png;base64,${"A".repeat(20 * 1024 * 1024)}`,
            limit + 1,
        ),
    ).toBe(413);
    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
});

test("large Responses at exactly 100 MiB reuse the same Media URL as Chat", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { key } = await createTestApiKey({ user: { packBalance: 100 } });
    const model = "openai/gpt-6.3-astra";
    const base64 = "A".repeat(12 * 1024 * 1024);
    const uri = `data:image/png;base64,${base64}`;
    const chatPart = new Blob([
        JSON.stringify({
            type: "image_url",
            image_url: { url: uri },
        }),
    ]);
    const image = new Blob([
        JSON.stringify({ type: "input_image", image_url: uri }),
    ]);
    const state = mocks.responsesDirect.state;
    const json = new Blob([
        `{"model":"${model}","input":[{"role":"user","content":[`,
        ...Array.from({ length: 8 }, (_, i) =>
            i ? [",", image] : [image],
        ).flat(),
        "]}]}",
    ]);
    const length = 100 * 1024 * 1024;
    const large = new Blob([json, " ".repeat(length - json.size)]);
    const chat = new Blob([
        `{"model":"${model}","messages":[{"role":"user","content":[`,
        chatPart,
        ",",
        chatPart,
        "]}]}",
    ]);
    for (const [path, body] of [
        ["responses", large],
        ["chat/completions", chat],
    ] as const) {
        const result = await fetchWorker(`/v1/${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "content-length": String(body.size),
                authorization: `Bearer ${key}`,
            },
            body: body.stream(),
        });
        const text = await result.response.text();
        await result.wait();
        expect(result.response.status, text.slice(0, 200)).toBe(200);
    }
    expect(state.requests.map((r) => r.body.model)).toEqual([
        "gpt-6.3-astra",
        "gpt-6.3-astra",
    ]);
    const urls = state.requests.map((r) =>
        (
            r.body.input as Array<{ content: Array<{ image_url: string }> }>
        )[0].content.map((p) => p.image_url),
    );
    expect(urls.map((list) => list.length)).toEqual([8, 2]);
    expect(new Set(urls.flat()).size).toBe(1);
    expect(urls[0][0]).toMatch(
        /^https:\/\/media\.pollinations\.ai\/i_[a-f0-9]{64}$/,
    );
    expect(await env.MEDIA.has(new URL(urls[0][0]).pathname.slice(1))).toBe(
        true,
    );
    expect(
        mocks.tinybird.state.events.filter((e) => e.isBilledUsage),
    ).toHaveLength(2);
}, 30_000); // Parsing 100 MiB and uploading through Media can exceed 5 s on shared CI runners.

test("large Responses count stored images and PDFs together before adapted Bedrock dispatch", async ({
    mocks,
    paidApiKey,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
    const payload = "A".repeat(17 * 1024 * 1024);
    const body = new Blob([
        '{"model":"anthropic/claude-fable-5","input":[{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,',
        payload,
        '"},{"type":"input_file","file_data":"data:application/pdf;base64,',
        payload,
        '"}]}]}',
    ]);
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "content-length": String(body.size),
            authorization: `Bearer ${paidApiKey}`,
        },
        body: body.stream(),
    });
    const text = await response.text();
    await wait();
    expect(response.status, text.slice(0, 200)).toBe(400);
    expect(text).toContain("20 MiB");
    expect(mocks.portkeyDirect.state.requests).toHaveLength(0);
    expect(mocks.responsesDirect.state.requests).toHaveLength(0);
});
test("large Responses skip a backup that cannot inline 27 MiB of repeated images", async ({
    mocks,
    paidApiKey,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const state = mocks.responsesDirect.state;
    state.failResponse = "unavailable";
    const image = JSON.stringify({
        type: "input_image",
        image_url: `data:image/png;base64,${"A".repeat(12 * 1024 * 1024)}`,
    });
    const body = new Blob([
        '{"model":"openai/gpt-6.2-astra","input":[{"role":"user","content":[',
        image,
        ",",
        image,
        ",",
        image,
        "]}]}",
    ]);
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "content-length": String(body.size),
            authorization: `Bearer ${paidApiKey}`,
        },
        body: body.stream(),
    });
    const text = await response.text();
    await wait();
    expect(response.status, text.slice(0, 200)).toBe(200);
    expect(state.requests.map((r) => new URL(r.url).hostname)).toEqual([
        "myceli-prod-eastus-b.openai.azure.com",
        "api.openai.com",
    ]);
    expect(state.requests[1].body.input).toEqual(state.requests[0].body.input);
    expect(
        mocks.tinybird.state.events.filter((e) => e.isBilledUsage),
    ).toHaveLength(1);
});

test.for(["openai/gpt-6.3-astra", "anthropic/claude-haiku-4.5"])(
    "large Responses use known PDF size and route-specific format on %s",
    async (model, { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
        const state = mocks.responsesDirect.state;
        state.failResponse = "unavailable";
        const { key } = await createTestApiKey({
            user: { packBalance: 2, tierBalance: 0 },
        });
        const file = {
            type: "input_file",
            filename: "tiny.pdf",
            file_data: "data:application/pdf;base64,JVBERi0=",
        };
        const json = JSON.stringify({
            model,
            input: [
                {
                    role: "user",
                    content: [
                        { type: "input_text", text: "Read this PDF" },
                        file,
                    ],
                },
            ],
        });
        const body = new Blob([
            json,
            " ".repeat(32 * 1024 * 1024 + 1 - json.length),
        ]);
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "content-length": String(body.size),
                authorization: `Bearer ${key}`,
            },
            body: body.stream(),
        });
        const text = await response.text();
        await wait();
        expect(response.status, text.slice(0, 200)).toBe(200);
        if (model.startsWith("openai/")) {
            expect(state.requests[0].body.input).toEqual([
                {
                    role: "user",
                    content: [
                        expect.anything(),
                        {
                            type: "input_file",
                            file_url: expect.stringMatching(
                                /^https:\/\/media\.pollinations\.ai\/i_/,
                            ),
                        },
                    ],
                },
            ]);
            expect(state.requests[1].body).toMatchObject({
                model: "global.openai.gpt-6.3-astra",
                input: [{ content: [expect.anything(), file] }],
            });
        } else {
            expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
                messages: [
                    {
                        content: [
                            expect.anything(),
                            {
                                type: "file",
                                file: {
                                    file_data: "JVBERi0=",
                                    mime_type: "application/pdf",
                                },
                            },
                        ],
                    },
                ],
            });
        }
        expect(
            mocks.tinybird.state.events.filter((e) => e.isBilledUsage),
        ).toHaveLength(1);
    },
);

test("large Responses stream retries from stored input when the backup needs base64", async ({
    mocks,
    paidApiKey,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const state = mocks.responsesDirect.state;
    state.failResponse = "unavailable";
    const image = `data:image/png;base64,${png1x1Base64}`;
    const json = JSON.stringify({
        model: "openai/gpt-6.3-astra",
        stream: true,
        input: [
            {
                type: "function_call",
                name: "capture",
                call_id: "shot",
                arguments: "{}",
            },
            {
                type: "function_call_output",
                call_id: "shot",
                output: [{ type: "input_image", image_url: image }],
            },
            {
                role: "user",
                content: [{ type: "input_image", image_url: image }],
            },
        ],
    });
    // The first byte above the inline boundary takes the Media path.
    const body = new Blob([
        json,
        " ".repeat(32 * 1024 * 1024 + 1 - json.length),
    ]);
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "content-length": String(body.size),
            authorization: `Bearer ${paidApiKey}`,
        },
        body: body.stream(),
    });
    const text = await response.text();
    await wait();
    expect(response.status, text.slice(0, 200)).toBe(200);
    expect(text).toContain("response.completed");
    expect(state.requests.map((r) => r.body)).toMatchObject([
        {
            model: "gpt-6.3-astra",
            input: [
                expect.anything(),
                {
                    output: [
                        {
                            image_url: expect.stringMatching(
                                /^https:\/\/media\.pollinations\.ai\/i_/,
                            ),
                        },
                    ],
                },
                {
                    content: [
                        {
                            image_url: expect.stringMatching(
                                /^https:\/\/media\.pollinations\.ai\/i_/,
                            ),
                        },
                    ],
                },
            ],
        },
        {
            model: "global.openai.gpt-6.3-astra",
            input: [
                expect.anything(),
                { output: [{ image_url: image }] },
                { content: [{ image_url: image }] },
            ],
        },
    ]);
    expect(
        mocks.tinybird.state.events.filter((e) => e.isBilledUsage),
    ).toHaveLength(1);
});

test.for([false, true])(
    "rejects nested 12h cache breakpoints before dispatch (stream=%s)",
    async (stream, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body: JSON.stringify({
                model: "openai/gpt-6.3-astra",
                stream,
                input: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "input_text",
                                text: "prefix",
                                prompt_cache_breakpoint: {
                                    mode: "explicit",
                                    ttl: "12h",
                                },
                            },
                        ],
                    },
                ],
            }),
        });
        const body = await response.text();
        await wait();
        expect(response.status, body).toBe(400);
        expect(body).toContain("30m");
        expect(mocks.responsesDirect.state.requests).toHaveLength(0);
    },
);

test.for(["early_tool", "malformed_tool"] as const)(
    "malformed native streamed tool records only our cost (%s)",
    async (failure, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.reportMedia = true;
        mocks.responsesDirect.state.failResponse = failure;
        const caller = await createTestApiKey({
            user: { packBalance: 100, tierBalance: 0 },
        });
        const content = crypto.randomUUID();
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model: "openai/gpt-6.3-astra",
                stream: true,
                input: content,
            }),
        });
        const text = await response.text();
        await wait();
        expect(response.status).toBe(200);
        expect(text).toContain("error");
        expect(text).not.toMatch(
            /broken|must stay hidden|unbilledUsage|video_tokens|response.completed|\[DONE\]/,
        );
        expect(mocks.tinybird.state.events).toHaveLength(1);
        const [event] = mocks.tinybird.state.events;
        expect(event).toMatchObject({
            isBilledUsage: false,
            tokenCountPromptVideo: 3,
            tokenCountPromptAudio: 2,
            totalPrice: 0,
        });
        expect(event.totalCost).toBeCloseTo(0.0003628, 12);
        expect(
            (await getUserBalance(drizzle(env.DB), caller.userId)).packBalance,
        ).toBe(100);
    },
);

test.for([true, false])(
    "malformed tools never override a provider refusal on buffered routes (chat=%s)",
    async (chat, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const state = mocks.responsesDirect.state;
        state.failResponse = "early_tool_filter";
        state.reportMedia = true;
        const content = crypto.randomUUID();
        const { response, wait } = await fetchWorker(
            chat ? "/v1/chat/completions" : "/v1/responses",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${paidApiKey}`,
                },
                body: JSON.stringify({
                    model: "openai/gpt-6.3-astra",
                    stream: false,
                    ...(chat
                        ? { messages: [{ role: "user", content }] }
                        : { input: content }),
                }),
            },
        );
        const text = await response.text();
        await wait();
        expect(state.requests).toHaveLength(1);
        expect(response.status).toBe(chat ? 422 : 200);
        if (!chat)
            expect(JSON.parse(text)).toMatchObject({
                status: "failed",
                error: { code: "content_filter" },
            });
        expect(mocks.tinybird.state.events).toHaveLength(1);
        const [event] = mocks.tinybird.state.events;
        expect(event).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptVideo: 3,
        });
        expect(event.totalCost).toBeCloseTo(0.0003628, 12);
    },
);

test.for(["early_tool", "malformed_tool"] as const)(
    "JSON Responses discard %s, keep its cost and bill only the valid retry",
    async (failure, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.reportMedia = true;
        mocks.responsesDirect.state.failResponse = failure;
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body: JSON.stringify({
                model: "openai/gpt-6.3-astra",
                input: crypto.randomUUID(),
                stream: false,
            }),
        });
        const text = await response.text();
        await wait();
        expect(response.status, text.slice(0, 200)).toBe(200);
        expect(text).not.toMatch(/broken|function_call|unbilledUsage/);
        expect(
            mocks.responsesDirect.state.requests.map((r) => r.body.model),
        ).toEqual(["gpt-6.3-astra", "global.openai.gpt-6.3-astra"]);
        expect(mocks.tinybird.state.events).toHaveLength(2);
        for (const event of mocks.tinybird.state.events) {
            expect(event.tokenCountPromptVideo).toBe(3);
            expect(event.totalCost).toBeCloseTo(0.0003628, 12);
            expect(event.isBilledUsage).toBe(
                event.modelUsed === "openai/gpt-6.3-astra:aws",
            );
            expect(event.totalPrice).toBeCloseTo(
                event.isBilledUsage ? 0.0002721 : 0,
                10,
            );
        }
    },
);
test.for([
    { chat: true, stream: false, failed: false },
    { chat: true, stream: true, failed: false },
    { chat: false, stream: false, failed: false },
    { chat: false, stream: true, failed: false },
    { chat: true, stream: false, failed: true },
    { chat: false, stream: false, failed: true },
    { chat: true, stream: true, failed: true },
    { chat: false, stream: true, failed: true },
])(
    "Astra media accounting chat=$chat stream=$stream failed=$failed",
    async ({ chat, stream, failed }, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.reportMedia = true;
        mocks.responsesDirect.state.failResponse = failed && "content_filter";
        const caller = await createTestApiKey({
            user: { packBalance: 100, tierBalance: 0 },
        });
        const content = crypto.randomUUID();
        const { response, wait } = await fetchWorker(
            chat ? "/v1/chat/completions" : "/v1/responses",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${caller.key}`,
                },
                body: JSON.stringify({
                    model: "openai/gpt-6.3-astra",
                    stream,
                    ...(chat
                        ? { messages: [{ role: "user", content }] }
                        : { input: content }),
                }),
            },
        );
        const body = await response.text();
        await wait();
        expect(response.status, body).toBe(failed && chat ? 422 : 200);
        if (failed && chat)
            expect(body).not.toMatch(/unbilledUsage|audio_tokens|video_tokens/);
        expect(mocks.tinybird.state.events).toHaveLength(1);
        const [event] = mocks.tinybird.state.events;
        expect(event).toMatchObject({
            tokenCountPromptText: 4,
            tokenCountPromptAudio: 2,
            tokenCountPromptVideo: 3,
            tokenCountPromptCached: 2,
            tokenCountPromptCacheWrite: 1,
            tokenPricePromptAudio: 6e-6,
            tokenPricePromptVideo: 6e-6,
            isBilledUsage: !failed,
        });
        const cost = (9 * 8 + 2 * 0.4 + 10 + 7 * 40) / 1e6;
        const price = failed ? 0 : cost * 0.75;
        expect(event.totalCost).toBeCloseTo(cost, 12);
        expect(event.totalPrice).toBeCloseTo(price, 10);
        const balance = await getUserBalance(drizzle(env.DB), caller.userId);
        expect(balance.packBalance).toBeCloseTo(100 - price, 8);
    },
);

test.for([
    {
        deployment: "gpt-6.3-astra",
        cost: 0.0003628,
        price: 0.0002721,
        failure: "malformed_tool",
    },
    {
        deployment: "gpt-6.3-astra",
        cost: 0.0003628,
        price: 0.0002721,
        failure: "nested_error",
    },
    {
        deployment: "gpt-6.3-astra",
        cost: 0.0003628,
        price: 0.0002721,
        failure: "early_tool",
        stream: true,
    },
    {
        deployment: "gpt-6.3-astra",
        cost: 0.0003628,
        price: 0.0002721,
        failure: "duplicate_tool",
        stream: true,
    },
    {
        deployment: "gpt-6.2-astra",
        cost: 0.0003628,
        price: 0.0002721,
        failure: "server_error",
    },
    // The ledger rounds the customer quote to eight decimal places.
    {
        deployment: "gpt-6.2-sol",
        cost: 0.0000907,
        price: 0.00006803,
        failure: "server_error",
    },
] as const)(
    "Global retry accounting for $deployment after $failure (stream=$stream) records both costs and charges once",
    async ({ deployment, cost, price, failure, ...options }, { mocks }) => {
        const model = `openai/${deployment}`;
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.reportMedia = true;
        mocks.responsesDirect.state.failResponse = failure;
        const caller = await createTestApiKey({
            user: { packBalance: 100, tierBalance: 0 },
        });
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: crypto.randomUUID() }],
                ...options,
            }),
        });
        const body = await response.text();
        await wait();
        expect(response.status, body).toBe(200);
        expect(body).not.toMatch(
            /broken|must stay hidden|provider failed|unbilledUsage/,
        );
        expect(
            mocks.responsesDirect.state.requests.map((r) => r.body.model),
        ).toEqual([deployment, `global.openai.${deployment}`]);
        expect(mocks.tinybird.state.events).toHaveLength(2);
        for (const event of mocks.tinybird.state.events) {
            expect(event.tokenCountPromptVideo).toBe(3);
            expect(event.tokenCountPromptAudio).toBe(2);
            expect(event.totalCost).toBeCloseTo(cost, 12);
            expect(event.isBilledUsage).toBe(
                event.modelUsed === `${model}:aws`,
            );
            expect(event.totalPrice).toBeCloseTo(
                event.isBilledUsage ? price : 0,
                10,
            );
        }
        const balance = await getUserBalance(drizzle(env.DB), caller.userId);
        expect(balance.packBalance).toBeCloseTo(100 - price, 8);
    },
);

test("Chat-over-Responses streaming converts events and bills terminal usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5.6-luna",
            stream: true,
            messages: [{ role: "user", content: "adapted Responses stream" }],
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain('"object":"chat.completion.chunk"');
    expect(stream).toContain('"content":"direct response"');
    expect(stream).toContain('"cache_write_tokens":1');
    expect(stream).toContain("data: [DONE]");
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.responsesDirect.state.requests[0].body).toMatchObject({
        model: "gpt-5.6-luna",
        stream: true,
        store: false,
    });
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "openai/gpt-5.6-luna",
        modelUsed: "openai/gpt-5.6-luna",
        tokenCountPromptText: 9,
        tokenCountPromptCached: 2,
        tokenCountPromptCacheWrite: 1,
        tokenCountCompletionText: 4,
        tokenCountCompletionReasoning: 3,
        isBilledUsage: true,
    });
});

test("Chat-over-Responses stream without usage fails closed and remains unbilled", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.omitUsage = true;
    const caller = await createTestApiKey({
        name: "missing-adapted-responses-stream-usage",
        user: { packBalance: 100 },
    });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5.6-luna",
            stream: true,
            messages: [
                { role: "user", content: "missing adapted stream usage" },
            ],
        }),
    });

    expect(response.status, await response.clone().text()).toBe(200);
    const stream = await response.text();
    expect(stream).toContain('"code":"usage_missing"');
    expect(stream).not.toContain("[DONE]");
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        modelRequested: "openai/gpt-5.6-luna",
        modelUsed: "openai/gpt-5.6-luna",
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "usage_missing",
    });
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test("Chat-over-Responses stream that fails before output is served by the fallback", async ({
    mocks,
    paidApiKey,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.failResponse = "server_error";
    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5.6-sol",
            stream: true,
            messages: [{ role: "user", content: crypto.randomUUID() }],
        }),
    });

    const stream = await response.text();
    await wait();
    expect(response.status, stream).toBe(200);
    expect(stream).toContain('"content":"direct response"');
    expect(stream).toContain("data: [DONE]");
    expect(stream).not.toContain("provider failed");
    expect(
        mocks.responsesDirect.state.requests.map((r) => r.body.model),
    ).toEqual(["gpt-5.6-sol", "global.openai.gpt-5.6-sol"]);

    const { events } = mocks.tinybird.state;
    expect(events).toHaveLength(2);
    expect(events.find((event) => !event.isFinal)).toMatchObject({
        responseStatus: 502,
        modelUsed: "openai/gpt-5.6-sol",
        isBilledUsage: false,
        errorMessage: "server_error",
    });
    expect(events.find((event) => event.isFinal)).toMatchObject({
        responseStatus: 200,
        modelUsed: "openai/gpt-5.6-sol:aws",
        fallbackUsed: true,
        isBilledUsage: true,
    });
});

const malformedTool = {
    type: "response.output_item.done",
    item: { type: "function_call", call_id: "broken", name: "", arguments: "" },
};
const refusalMessage = {
    type: "message",
    id: "msg_refused",
    role: "assistant",
    status: "completed",
    content: [{ type: "refusal", refusal: "I can't help with that." }],
};
const refusedUsage = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };
const filtered = {
    status: "incomplete",
    incomplete_details: { reason: "content_filter" },
    output: [],
};
// JSON only: a stream needs no output list to end with `content_filter`.
const filteredWithoutOutput = {
    type: "response.incomplete",
    response: { ...filtered, output: undefined, usage: refusedUsage },
};
const announcedRefusal = {
    type: "response.content_part.added",
    item_id: "msg_refused",
    part: { type: "refusal", refusal: "" },
};
const failed = (error: object, extra = {}) => ({
    type: "response.failed",
    response: {
        status: "failed",
        output: [],
        error: { ...error, usage: refusedUsage },
        usage: refusedUsage,
        ...extra,
    },
});
const refusals: [string, Record<string, unknown>[]][] = [
    [
        "a policy failure",
        [failed({ code: "cyber_policy", message: "Declined" })],
    ],
    [
        "a standalone policy error",
        [
            {
                type: "error",
                code: "cyber_policy",
                message: "Declined",
                usage: refusedUsage,
            },
        ],
    ],
    [
        "a standalone policy error with a response object",
        [
            {
                type: "error",
                response: {
                    error: { code: "cyber_policy", message: "Declined" },
                    usage: refusedUsage,
                },
            },
        ],
    ],
    // The refusal can sit on the event while its response has a generic error.
    ...(["error", "response.failed"] as const).flatMap((type) =>
        [{ error_type: "refusal" }, { code: "cyber_policy" }].map(
            (outer): [string, Record<string, unknown>[]] => [
                `${Object.values(outer)[0]} on an outer ${type} event`,
                [
                    {
                        ...failed({
                            code: "server_error",
                            message: "Provider returned error",
                        }),
                        type,
                        ...outer,
                    },
                ],
            ],
        ),
    ),
    [
        "a policy code under a generic outer code",
        [
            {
                ...failed({ code: "cyber_policy", message: "Declined" }),
                code: "server_error",
            },
        ],
    ],
    [
        "a policy error beside a generic response error",
        [
            {
                ...failed({ code: "server_error", message: "Provider failed" }),
                error: { code: "cyber_policy", message: "Declined" },
            },
        ],
    ],
    [
        "a refusal message under a generic outer message",
        [
            {
                ...failed({
                    code: "server_error",
                    message: "Content flagged for violence",
                }),
                message: "Provider failed",
            },
        ],
    ],
    [
        "a refusal named only in the raw provider error",
        [
            failed({
                code: "server_error",
                message: "Provider returned error",
                metadata: { raw: "Content flagged for violence" },
            }),
        ],
    ],
    [
        "a policy failure without a response object",
        [
            {
                type: "response.failed",
                error: { code: "cyber_policy", message: "Declined" },
                usage: refusedUsage,
            },
        ],
    ],
    [
        "a policy failure after a malformed tool",
        [malformedTool, failed({ code: "cyber_policy", message: "Declined" })],
    ],
    [
        "a refusal message after a malformed tool",
        [
            malformedTool,
            {
                type: "response.completed",
                response: {
                    status: "completed",
                    output: [refusalMessage],
                    usage: refusedUsage,
                },
            },
        ],
    ],
    [
        "a content filter stop after a malformed tool",
        [
            malformedTool,
            {
                type: "response.incomplete",
                response: { ...filtered, usage: refusedUsage },
            },
        ],
    ],
    [
        "a typed refusal with a generic message",
        [
            failed(
                { code: "server_error", message: "Provider returned error" },
                { error_type: "refusal" },
            ),
        ],
    ],
    [
        "a failure after a refusal is announced without text",
        [
            announcedRefusal,
            failed({ code: "server_error", message: "Provider failed" }),
        ],
    ],
    ["an announced refusal without a final event", [announcedRefusal]],
    [
        "an announced refusal with empty usage",
        [
            announcedRefusal,
            {
                type: "response.completed",
                response: { status: "completed", output: [], usage: {} },
            },
        ],
    ],
    [
        "a content filter stop without usage",
        [{ type: "response.incomplete", response: filtered }],
    ],
];

const refusalCases = [
    ...refusals.flatMap(([name, events]) => [
        { name, events, chat: true, stream: true },
        { name, events, chat: true, stream: false },
        // A native stream opens at once, so only its JSON form can fall back.
        { name, events, chat: false, stream: false },
    ]),
    ...[true, false].map((chat) => ({
        name: "a content filter stop without an output list",
        events: [filteredWithoutOutput],
        chat,
        stream: false,
    })),
];

test.for(
    refusalCases.flatMap((refusal) => [
        { ...refusal, reset: false },
        { ...refusal, reset: true },
    ]),
)(
    "a refusal never reaches the fallback: $name (chat=$chat, stream=$stream, reset=$reset)",
    async ({ events, chat, stream, reset }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.firstEvents = events;
        mocks.responsesDirect.state.dropAfterFirstEvents = reset;
        const content = crypto.randomUUID();
        const { response, wait } = await fetchWorker(
            chat ? "/v1/chat/completions" : "/v1/responses",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${paidApiKey}`,
                },
                body: JSON.stringify({
                    model: "openai/gpt-5.6-sol",
                    stream,
                    ...(chat
                        ? { messages: [{ role: "user", content }] }
                        : { input: content }),
                }),
            },
        );
        const body = await response.text();
        await wait();
        expect(mocks.responsesDirect.state.requests).toHaveLength(1);
        expect(response.status, body).toBe(422);
        expect(body).not.toContain("_tokens");
        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            isFinal: true,
            isBilledUsage: false,
        });
    },
);

const paths = [
    { chat: true, stream: true },
    { chat: true, stream: false },
    { chat: false, stream: false },
];
const inputErrors = [
    "invalid_prompt",
    "invalid_image",
    "invalid_base64_image",
    "image_parse_error",
    "empty_image_file",
    "invalid_image_format",
    "invalid_image_mode",
    "unsupported_image_media_type",
    "image_too_large",
    "image_too_small",
    "image_file_too_large",
    "image_file_not_found",
];

async function callSol(
    { chat, stream }: { chat: boolean; stream: boolean },
    key: string,
    model = "openai/gpt-5.6-sol",
) {
    const content = crypto.randomUUID();
    const { response, wait } = await fetchWorker(
        chat ? "/v1/chat/completions" : "/v1/responses",
        {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${key}`,
            },
            body: JSON.stringify({
                model,
                stream,
                ...(chat
                    ? { messages: [{ role: "user", content }] }
                    : { input: content }),
            }),
        },
    );
    const body = await response.text();
    await wait();
    return { response, body };
}

test.for([
    ...inputErrors.flatMap((code) =>
        paths.map((path) => ({
            code,
            message: "Unusable input",
            status: 400,
            ...path,
        })),
    ),
    ...paths.map((path) => ({
        code: "invalid_prompt",
        message: "Your prompt was flagged",
        status: 422,
        ...path,
    })),
    // No backup route guarantees a region.
    ...paths.map((path) => ({
        code: "data_residency_mismatch",
        message: "Region not allowed",
        status: 502,
        ...path,
    })),
    // The control: a provider failure still pays for one backup.
    ...paths.map((path) => ({
        code: "server_error",
        message: "Provider failed",
        status: 200,
        ...path,
    })),
])(
    "a streamed $code returns $status (chat=$chat, stream=$stream)",
    async ({ code, message, status, ...path }, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.firstEvents = [failed({ code, message })];
        const caller = await createTestApiKey({
            user: { packBalance: 100, tierBalance: 0 },
        });
        const { response, body } = await callSol(path, caller.key);
        expect(response.status, body).toBe(status);
        const { events } = mocks.tinybird.state;
        const retried = status === 200;
        expect(mocks.responsesDirect.state.requests).toHaveLength(
            retried ? 2 : 1,
        );
        expect(events).toHaveLength(retried ? 2 : 1);
        const primary = events.find(
            (event) => event.modelUsed === "openai/gpt-5.6-sol",
        );
        expect(primary).toMatchObject({ isBilledUsage: false, totalPrice: 0 });
        expect(primary?.totalCost).toBeGreaterThan(0);
        expect(events.filter((event) => event.isBilledUsage)).toHaveLength(
            retried ? 1 : 0,
        );
        const { packBalance } = await getUserBalance(
            drizzle(env.DB),
            caller.userId,
        );
        if (retried) expect(packBalance).toBeLessThan(100);
        else {
            expect(packBalance).toBe(100);
            expect(body).not.toContain("_tokens");
        }
    },
);

test.for(
    [true, false].flatMap((stream) => [
        { stream, reset: false },
        { stream, reset: true },
    ]),
)(
    "a complete failed native response keeps its usage private (stream=$stream, reset=$reset)",
    async ({ stream, reset }, { mocks }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const event = failed(
            { code: "server_error", message: "Provider failed" },
            { id: "resp_failed", object: "response", model: "gpt-5.6-sol" },
        );
        mocks.responsesDirect.state.firstEvents = [event];
        mocks.responsesDirect.state.dropAfterFirstEvents = reset;
        const caller = await createTestApiKey({
            user: { packBalance: 100, tierBalance: 0 },
        });
        const { response, body } = await callSol(
            { chat: false, stream },
            caller.key,
        );
        expect(response.status, body).toBe(200);
        expect(body).toContain('"status":"failed"');
        expect(body).toContain('"usage":null');
        expect(body).toContain('"message":"Provider failed"');
        expect(body).not.toContain("_tokens");
        expect([...response.headers.keys()].join()).not.toContain("usage");
        expect(mocks.responsesDirect.state.requests).toHaveLength(1);
        const { events } = mocks.tinybird.state;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
        });
        expect(events[0].totalCost).toBeGreaterThan(0);
        const balance = await getUserBalance(drizzle(env.DB), caller.userId);
        expect(balance.packBalance).toBe(100);
    },
);

test.for(paths)(
    "an outer error never hides a residency mismatch (chat=$chat, stream=$stream)",
    async (path, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.firstEvents = [
            {
                type: "error",
                code: "server_error",
                message: "Provider failed",
                response: {
                    status: "failed",
                    error: { code: "data_residency_mismatch" },
                    usage: refusedUsage,
                },
            },
        ];
        const { response, body } = await callSol(path, paidApiKey);
        expect(response.status, body).toBe(502);
        expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    },
);

test.for(
    paths.flatMap((path) => [
        { code: "image_file_not_found", status: 400, attempts: 2, ...path },
        // The control: this 400 is about one route's own limits.
        { code: "unsupported_parameter", status: 200, attempts: 3, ...path },
    ]),
)(
    "a backup's $code ends after $attempts attempts (chat=$chat, stream=$stream)",
    async ({ code, status, attempts, ...path }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { state } = mocks.responsesDirect;
        state.firstEvents = [
            failed({ code: "server_error", message: "Provider failed" }),
        ];
        state.backupRejection = { code, message: "Rejected" };
        const { response, body } = await callSol(
            path,
            paidApiKey,
            "openai/gpt-5.6-terra",
        );
        expect(response.status, body).toBe(status);
        expect(state.requests).toHaveLength(attempts);
    },
);

test.for([
    { shape: "reset before separator", chat: true, stream: true, status: 422 },
    ...paths.flatMap((path) => [
        { shape: "HTTP refusal", ...path, status: 422 },
        { shape: "HTTP image error", ...path, status: 400 },
        { shape: "rate-limited missing file", ...path, status: 400 },
    ]),
    {
        shape: "incomplete JSON refusal",
        chat: false,
        stream: false,
        status: 422,
    },
])(
    "a terminal $shape stops fallback and keeps cost private (chat=$chat, stream=$stream)",
    async ({ shape, chat, stream, status }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { state } = mocks.responsesDirect;
        const wrappedRefusal = {
            code: "cyber_policy",
            error: {
                code: "server_error",
                message: "Declined",
                usage: refusedUsage,
            },
        };
        let model = "openai/gpt-5.6-sol";
        switch (shape) {
            case "reset before separator":
                state.firstEvents = [
                    failed({ code: "cyber_policy", message: "Declined" }),
                ];
                state.omitFinalSeparator = true;
                state.dropAfterFirstEvents = true;
                break;
            case "HTTP refusal":
                state.firstHttpError = { status: 503, body: wrappedRefusal };
                break;
            case "HTTP image error":
                state.firstHttpError = {
                    status: 400,
                    body: {
                        error: {
                            code: "invalid_image",
                            message: "Invalid image",
                            usage: refusedUsage,
                        },
                    },
                };
                break;
            case "incomplete JSON refusal":
                model = "qwen/qwen3.8-flash";
                state.firstEvents = [
                    { response: { status: "failed", ...wrappedRefusal } },
                ];
                break;
            case "rate-limited missing file":
                state.firstEvents = [
                    {
                        ...failed({
                            code: "image_file_not_found",
                            message: "File missing",
                        }),
                        code: "rate_limit_exceeded",
                    },
                ];
                break;
        }
        const { response, body } = await callSol(
            { chat, stream },
            paidApiKey,
            model,
        );
        expect(state.requests).toHaveLength(1);
        expect(response.status, body).toBe(status);
        expect(body).not.toContain("_tokens");
        expect(mocks.tinybird.state.events).toHaveLength(1);
        const [event] = mocks.tinybird.state.events;
        expect(event).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptText: 9,
        });
        expect(event.totalCost).toBeGreaterThan(0);
    },
);

const receipt = { id: "resp_failed", object: "response", model: "gpt-5.6-sol" };
test.for([
    ...[{}, receipt].flatMap((extra) =>
        [...paths, { chat: false, stream: true }].map((path) => ({
            extra,
            model: "openai/gpt-5.6-sol",
            complete: "id" in extra,
            ...path,
        })),
    ),
    // This route answers with JSON instead of a collected stream.
    {
        extra: receipt,
        model: "qwen/qwen3.8-flash",
        complete: true,
        chat: false,
        stream: false,
    },
])(
    "usage only in a failed response's error is recorded ($model, chat=$chat, stream=$stream, complete=$complete)",
    async ({ extra, model, chat, stream }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { state } = mocks.responsesDirect;
        state.firstEvents = [
            failed(
                { code: "invalid_prompt", message: "Unusable input" },
                { ...extra, usage: null },
            ),
        ];
        const { response, body } = await callSol(
            { chat, stream },
            paidApiKey,
            model,
        );
        expect(body).toContain("Unusable input");
        expect(body).not.toContain("_tokens");
        expect([...response.headers.keys()].join()).not.toContain("usage");
        expect(state.requests).toHaveLength(1);
        const { events } = mocks.tinybird.state;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptText: 9,
        });
        expect(events[0].totalCost).toBeGreaterThan(0);
    },
);

test.for(["error", "response.failed"])(
    "a native %s named only by its SSE event keeps usage private",
    async (name, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const { state } = mocks.responsesDirect;
        state.firstEventName = name;
        const error = {
            code: "server_error",
            message: "Provider failed",
            usage: refusedUsage,
        };
        state.firstEvents = [
            name === "error" ? { error } : { response: { error } },
        ];
        const { body } = await callSol(
            { chat: false, stream: true },
            paidApiKey,
        );
        expect(body).toContain("Provider failed");
        expect(body).not.toContain("_tokens");
        const { events } = mocks.tinybird.state;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            isBilledUsage: false,
            tokenCountPromptText: 9,
        });
    },
);

test.for([
    { shape: "event", event: { usage: refusedUsage } },
    { shape: "response", event: { response: { usage: refusedUsage } } },
    {
        shape: "error",
        event: {
            error: {
                code: "server_error",
                message: "Provider failed",
                usage: refusedUsage,
            },
        },
    },
    {
        shape: "response error",
        event: {
            response: {
                error: {
                    code: "server_error",
                    message: "Provider failed",
                    usage: refusedUsage,
                },
            },
        },
    },
])(
    "a native error stream keeps usage on its $shape private",
    async ({ event }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        mocks.responsesDirect.state.firstEvents = [
            {
                type: "error",
                code: "server_error",
                message: "Provider failed",
                ...event,
            },
        ];
        const { body } = await callSol(
            { chat: false, stream: true },
            paidApiKey,
        );
        expect(body).toContain("Provider failed");
        expect(body).not.toContain("_tokens");
        const { events } = mocks.tinybird.state;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            isBilledUsage: false,
            totalPrice: 0,
            tokenCountPromptText: 9,
        });
        expect(events[0].totalCost).toBeGreaterThan(0);
    },
);

test.for([
    { name: "keeps a finished answer", finished: true, attempts: 1 },
    { name: "tries the backup without one", finished: false, attempts: 2 },
])(
    "a reset connection $name in buffered Chat",
    async ({ finished, attempts }, { mocks, paidApiKey }) => {
        await mocks.enable("tinybird", "responsesDirect");
        const response = {
            id: "resp_finished",
            object: "response",
            model: "gpt-5.6-sol",
        };
        mocks.responsesDirect.state.firstEvents = [
            { type: "response.created", response },
            ...(finished
                ? [
                      {
                          type: "response.completed",
                          response: {
                              ...response,
                              status: "completed",
                              output: [
                                  {
                                      ...refusalMessage,
                                      content: [
                                          { type: "output_text", text: "Done" },
                                      ],
                                  },
                              ],
                              usage: refusedUsage,
                          },
                      },
                  ]
                : []),
        ];
        mocks.responsesDirect.state.dropAfterFirstEvents = true;
        const { response: reply, wait } = await fetchWorker(
            "/v1/chat/completions",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${paidApiKey}`,
                },
                body: JSON.stringify({
                    model: "openai/gpt-5.6-sol",
                    messages: [{ role: "user", content: crypto.randomUUID() }],
                }),
            },
        );
        const body = await reply.text();
        await wait();
        expect(reply.status, body).toBe(200);
        expect(body).toContain(finished ? "Done" : "direct response");
        expect(mocks.responsesDirect.state.requests).toHaveLength(attempts);
    },
);

test("Chat-over-Responses stream failure after output is tracked as an upstream error and remains unbilled", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.failResponse = "late_server_error";
    const caller = await createTestApiKey({
        name: "failed-adapted-responses-stream",
        user: { packBalance: 100 },
    });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5.6-luna",
            stream: true,
            messages: [{ role: "user", content: "provider failure" }],
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain('"message":"provider failed"');
    expect(stream).not.toContain("[DONE]");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        modelRequested: "openai/gpt-5.6-luna",
        modelUsed: "openai/gpt-5.6-luna",
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "server_error",
        errorMessage: expect.not.stringContaining("provider failed"),
    });
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test("direct Responses JSON preserves protocol and bills once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "direct responses json",
            text: {
                format: {
                    type: "json_schema",
                    name: "answer",
                    schema: { type: "object" },
                },
            },
            tools: [
                {
                    type: "function",
                    name: "lookup",
                    parameters: { type: "object" },
                },
            ],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe("qwen/qwen3.8-flash");
    expect(response.headers.get("x-usage-prompt-text-tokens")).toBe("9");
    expect(response.headers.get("x-usage-prompt-cached-tokens")).toBe("2");
    expect(response.headers.get("x-usage-prompt-cache-write-tokens")).toBe("1");
    expect(response.headers.get("x-usage-completion-text-tokens")).toBe("4");
    expect(response.headers.get("x-usage-completion-reasoning-tokens")).toBe(
        "3",
    );
    await expect(response.json()).resolves.toMatchObject({
        object: "response",
        status: "completed",
        output: [{ type: "message" }],
    });
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.responsesDirect.state.requests[0]).toMatchObject({
        body: {
            model: "qwen3.8-flash",
            input: "direct responses json",
            store: false,
            text: { format: { type: "json_schema" } },
            tools: [{ type: "function", name: "lookup" }],
        },
        headers: { authorization: "Bearer test-dashscope-key" },
    });
    expect(mocks.responsesDirect.state.requests[0].body).not.toHaveProperty(
        "messages",
    );
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        modelRequested: "qwen/qwen3.8-flash",
        modelUsed: "qwen/qwen3.8-flash",
        tokenCountPromptText: 9,
        tokenCountPromptCached: 2,
        tokenCountPromptCacheWrite: 1,
        tokenCountCompletionText: 4,
        tokenCountCompletionReasoning: 3,
        isBilledUsage: true,
    });
});

// What Codex sends on its second turn: session metadata, encrypted reasoning
// requested, and the first turn's reasoning item replayed.
const codexSecondTurn = {
    model: "openai/gpt-6-astra",
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    client_metadata: { session_id: "codex-session" },
    input: [
        { role: "user", content: [{ type: "input_text", text: "first" }] },
        {
            type: "reasoning",
            id: "rs_1",
            summary: [],
            encrypted_content: "opaque-reasoning",
        },
        {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "answer" }],
        },
        { role: "user", content: [{ type: "input_text", text: "second" }] },
    ],
};

test("direct Responses passes a Codex turn's encrypted reasoning through and bills once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify(codexSecondTurn),
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.text()).toContain('"type":"response.completed"');
    await wait();

    const requests = mocks.responsesDirect.state.requests;
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toMatchObject({
        model: "gpt-6-astra",
        include: ["reasoning.encrypted_content"],
        input: codexSecondTurn.input,
    });
    expect(requests[0].body).not.toHaveProperty("client_metadata");
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "openai/gpt-6-astra",
        tokenCountCompletionReasoning: 3,
        isBilledUsage: true,
    });
});

test("direct Responses JSON rejects a successful envelope without usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.omitUsage = true;

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "missing usage must fail",
        }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
        error: {
            code: "BAD_GATEWAY",
            message: expect.stringContaining("omitted usage"),
        },
    });
    await wait();

    // OpenRouter and the Alibaba fallback both omit usage; neither bills.
    expect(mocks.responsesDirect.state.requests).toHaveLength(2);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    for (const event of mocks.tinybird.state.events) {
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
        });
    }
});

test("direct Responses SSE is unchanged and terminal usage bills once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "direct responses stream",
            stream: true,
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("event: response.output_text.delta");
    expect(stream).toContain('"type":"response.completed"');
    expect(stream).not.toContain("[DONE]");
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "qwen/qwen3.8-flash",
        tokenCountPromptText: 9,
        tokenCountPromptCached: 2,
        tokenCountCompletionText: 4,
        tokenCountCompletionReasoning: 3,
        isBilledUsage: true,
    });
});

test("direct Responses stream failure remains unbilled", async ({ mocks }) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.failResponse = "server_error";
    const caller = await createTestApiKey({
        name: "failed-native-responses-stream",
        user: { packBalance: 100 },
    });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "provider failure",
            stream: true,
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain('"type":"response.failed"');
    expect(stream).not.toContain('"code":"usage_missing"');
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        modelRequested: "qwen/qwen3.8-flash",
        modelUsed: "qwen/qwen3.8-flash",
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "server_error",
    });
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test("Responses streaming without usage fails closed and remains unbilled", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.omitUsage = true;
    const caller = await createTestApiKey({
        name: "missing-responses-stream-usage",
        user: { packBalance: 100 },
    });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "missing Responses stream usage",
            stream: true,
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("event: error");
    expect(stream).toContain('"type":"error"');
    expect(stream).toContain('"code":"usage_missing"');
    expect(stream).not.toContain("event: response.completed");
    await wait();

    expect(mocks.responsesDirect.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "usage_missing",
    });
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test("direct Responses tracks terminal type supplied only by the SSE event field", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.terminalTypeInEventOnly = true;

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "event field terminal",
            stream: true,
        }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("event: response.completed");
    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        tokenCountPromptText: 9,
        tokenCountCompletionText: 4,
        isBilledUsage: true,
    });
});

test("direct Responses rejects a non-SSE upstream before rewriting content-type", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");
    mocks.responsesDirect.state.wrongStreamContentType = true;

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: "wrong content type",
            stream: true,
        }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
        error: { message: expect.stringContaining("content-type") },
    });
    await wait();
    // OpenRouter and the Alibaba fallback fail the same way; neither bills.
    expect(mocks.tinybird.state.events).toHaveLength(2);
    for (const event of mocks.tinybird.state.events) {
        expect(event).toMatchObject({
            responseStatus: 502,
            isBilledUsage: false,
        });
    }
});

test("direct Responses returns 400 for reusable input state", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "qwen/qwen3.8-flash",
            input: [{ type: "item_reference", id: "item_123" }],
        }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        error: {
            type: "invalid_request_error",
            param: "input",
        },
    });
    await wait();
    expect(mocks.responsesDirect.state.requests).toHaveLength(0);
});

test.for([
    ["stepfun/step-3.7-flash", false],
    ["stepfun/step-3.7-flash", true],
    ["anthropic/claude-haiku-4.5", false],
    ["anthropic/claude-haiku-4.5", true],
    ["google/gemini-3.8-flash", false],
    ["google/gemini-3.8-flash", true],
] as const)(
    "Responses on Chat-only %s bills exactly like Chat (stream: %s)",
    async ([model, stream], { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect");
        const db = drizzle(env.DB);
        const call = async (path: string, body: Record<string, unknown>) => {
            const caller = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const before = await getUserBalance(db, caller.userId);
            const { response, wait } = await fetchWorker(path, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${caller.key}`,
                },
                body: JSON.stringify({ model, stream, ...body }),
            });
            expect(response.status).toBe(200);
            const text = await response.text();
            await wait();
            const after = await getUserBalance(db, caller.userId);
            return { text, charged: before.packBalance - after.packBalance };
        };

        const chat = await call("/v1/chat/completions", {
            messages: [{ role: "user", content: "vcr adapted billing" }],
        });
        const responses = await call("/v1/responses", {
            input: "vcr adapted billing",
        });

        // One provider call each, both in Chat form.
        expect(mocks.portkeyDirect.state.requests).toHaveLength(2);
        expect(mocks.portkeyDirect.state.requests[1]).toMatchObject({
            messages: [{ role: "user", content: "vcr adapted billing" }],
        });
        expect(mocks.portkeyDirect.state.requests[1]).not.toHaveProperty(
            "input",
        );
        if (stream) {
            expect(responses.text).toContain("event: response.completed");
            expect(responses.text).toContain('"input_tokens":7');
            expect(responses.text.trimEnd().endsWith("data: [DONE]")).toBe(
                true,
            );
        } else {
            expect(JSON.parse(responses.text)).toMatchObject({
                object: "response",
                status: "completed",
                model,
                output: [{ type: "message", role: "assistant" }],
                usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
            });
        }

        const [chatEvent, responsesEvent] = mocks.tinybird.state.events;
        expect(mocks.tinybird.state.events).toHaveLength(2);
        for (const field of [
            "modelUsed",
            "isBilledUsage",
            "tokenCountPromptText",
            "tokenCountCompletionText",
            "totalPrice",
        ] as const) {
            expect(responsesEvent[field]).toEqual(chatEvent[field]);
        }
        expect(responsesEvent).toMatchObject({
            responseStatus: 200,
            isBilledUsage: true,
            tokenCountPromptText: 7,
            tokenCountCompletionText: 3,
        });
        expect(responsesEvent.totalPrice).toBeGreaterThan(0);
        expect(responses.charged).toBeCloseTo(chat.charged, 12);
        expect(responses.charged).toBeCloseTo(responsesEvent.totalPrice, 12);
    },
);

test.for([
    {
        direction: "native to adapted",
        primary: "mistralai/mistral-small-3.2",
        fallback: "mistralai/mistral-small-3.2:deepinfra",
        failing: "responsesDirect",
    },
    {
        direction: "adapted to native",
        primary: "anthropic/claude-fable-5",
        fallback: "anthropic/claude-fable-5:openrouter:vertex-global",
        failing: "portkeyDirect",
    },
] as const)(
    "Responses falls back $direction and bills only the fallback",
    async ({ primary, fallback, failing }, { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
        mocks[failing].state.failStatus = 503;
        const caller = await createTestApiKey({ user: { packBalance: 100 } });
        const db = drizzle(env.DB);
        const before = await getUserBalance(db, caller.userId);
        const { response, wait } = await fetchWorker("/v1/responses", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model: primary,
                input: "vcr responses fallback",
            }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(fallback);
        expect(response.headers.get("x-fallback-target")).toBe(
            "config.targets[1]",
        );
        await expect(response.json()).resolves.toMatchObject({
            object: "response",
            status: "completed",
            output: [{ type: "message", role: "assistant" }],
        });
        await wait();

        // One attempt per upstream: Chat form for the adapted model, Responses
        // form for the native one.
        expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
        expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
            messages: [{ role: "user", content: "vcr responses fallback" }],
        });
        expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty(
            "input",
        );
        expect(mocks.responsesDirect.state.requests).toHaveLength(1);
        expect(mocks.responsesDirect.state.requests[0].body).toMatchObject({
            input: "vcr responses fallback",
            store: false,
        });
        expect(mocks.responsesDirect.state.requests[0].body).not.toHaveProperty(
            "messages",
        );

        const events = mocks.tinybird.state.events;
        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({
            modelUsed: primary,
            responseStatus: 503,
            isFinal: false,
            isBilledUsage: false,
        });
        expect(events[1]).toMatchObject({
            modelUsed: fallback,
            responseStatus: 200,
            fallbackUsed: true,
            isFinal: true,
            isBilledUsage: true,
        });
        expect(events[1].totalPrice).toBeGreaterThan(0);
        const after = await getUserBalance(db, caller.userId);
        expect(before.packBalance - after.packBalance).toBeCloseTo(
            events[1].totalPrice,
            12,
        );
    },
);

test.for(["chat/completions", "responses"] as const)(
    "Gemma inlines remote images on direct DeepInfra fallback and bills the Chutes rate (%s)",
    async (protocol) => {
        const model = "google/gemma-4-26b-a4b-it";
        const remoteImage = "https://gemma-reference.test/example.png";
        const text = "What color is the image?";
        const calls: string[] = [];
        const mocks = createFetchMock({
            tinybird: createMockTinybird(),
            upstreams: {
                state: {},
                reset: () => {},
                handlerMap: {
                    "openrouter.ai": async (request) => {
                        calls.push("openrouter");
                        expect(await request.json()).toMatchObject({
                            provider: {
                                only: ["chutes/fp4"],
                                allow_fallbacks: false,
                            },
                        });
                        return Response.json(
                            { error: { message: "Chutes unavailable" } },
                            { status: 503 },
                        );
                    },
                    "gemma-reference.test": async (request) => {
                        calls.push("image");
                        expect(request.url).toBe(remoteImage);
                        return new Response(
                            Buffer.from(png1x1Base64, "base64"),
                            {
                                headers: { "content-type": "image/png" },
                            },
                        );
                    },
                    [deepInfraHost]: async (request) => {
                        calls.push("deepinfra");
                        expect(new URL(request.url).pathname).toBe(
                            "/v1/openai/chat/completions",
                        );
                        expect(await request.json()).toMatchObject({
                            model: "google/gemma-4-26B-A4B-it",
                            messages: [
                                {
                                    role: "user",
                                    content: [
                                        { type: "text", text },
                                        {
                                            type: "image_url",
                                            image_url: {
                                                url: `data:image/png;base64,${png1x1Base64}`,
                                            },
                                        },
                                    ],
                                },
                            ],
                        });
                        return Response.json({
                            id: "gemma-fallback-test",
                            object: "chat.completion",
                            created: 1,
                            model: "google/gemma-4-26B-A4B-it",
                            choices: [
                                {
                                    index: 0,
                                    message: {
                                        role: "assistant",
                                        content: "Red",
                                    },
                                    finish_reason: "stop",
                                },
                            ],
                            usage: {
                                prompt_tokens: 283,
                                completion_tokens: 2,
                                total_tokens: 285,
                            },
                        });
                    },
                },
            },
        });
        await mocks.enable("tinybird", "upstreams");
        const caller = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 100 },
        });
        const { response, wait } = await fetchWorker(
            `/v1/${protocol}`,
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${caller.key}`,
                },
                body: JSON.stringify({
                    model,
                    ...(protocol === "responses"
                        ? {
                              input: [
                                  {
                                      role: "user",
                                      content: [
                                          { type: "input_text", text },
                                          {
                                              type: "input_image",
                                              image_url: remoteImage,
                                              detail: "auto",
                                          },
                                      ],
                                  },
                              ],
                          }
                        : {
                              messages: [
                                  {
                                      role: "user",
                                      content: [
                                          { type: "text", text },
                                          {
                                              type: "image_url",
                                              image_url: { url: remoteImage },
                                          },
                                      ],
                                  },
                              ],
                          }),
                }),
            },
            withInlineGenerationCoordinator({
                ...env,
                OPENROUTER_API_KEY: "test-openrouter",
                DEEPINFRA_API_KEY: "test-deepinfra",
            }),
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(`${model}:deepinfra`);
        expect(await response.text()).toContain("Red");
        await wait();
        expect(calls).toEqual(["openrouter", "image", "deepinfra"]);
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            modelUsed: `${model}:deepinfra`,
            modelProviderUsed: "deepinfra",
            totalPrice: 0.00001225,
        });
        expect(billed[0].totalCost).toBeCloseTo(0.00002049, 12);
        const balance = await getUserBalance(drizzle(env.DB), caller.userId);
        expect(balance.packBalance).toBeCloseTo(100 - billed[0].totalPrice, 12);
    },
);

test("Responses on a Chat-only model fails without provider usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            // A model without fallbacks, so the missing usage is final.
            model: "amazon/nova-micro-v1",
            input: "vcr missing chat usage",
        }),
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
        error: { message: expect.stringContaining("omitted usage") },
    });
    await wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        isBilledUsage: false,
    });
});

test("Responses stream on a Chat-only model fails without usage and is not billed", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const caller = await createTestApiKey({ user: { packBalance: 100 } });
    const db = drizzle(env.DB);
    const balanceBefore = await getUserBalance(db, caller.userId);
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "stepfun/step-3.7-flash",
            stream: true,
            input: "vcr missing chat stream usage",
        }),
    });

    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("event: error");
    expect(stream).toContain('"code":"usage_missing"');
    expect(stream).toContain("event: response.failed");
    expect(stream).not.toContain("response.completed");
    await wait();
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 502,
        isBilledUsage: false,
        totalPrice: 0,
        errorResponseCode: "usage_missing",
    });
    expect(await getUserBalance(db, caller.userId)).toEqual(balanceBefore);
});

test("Responses rejects what Chat cannot express before calling a Chat-only model", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "stepfun/step-3.7-flash",
            input: "must not reach chat",
            max_tool_calls: 2,
        }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        error: { type: "invalid_request_error", param: "max_tool_calls" },
    });
    await wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(0);
});

test("canonical model headers preserve provider-reported payload models", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [
                { role: "user", content: "provider model mismatch json" },
            ],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe("openai/gpt-5-nano");
    await expect(response.json()).resolves.toMatchObject({
        model: "provider-model-version",
    });
    await wait();
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "openai/gpt-5-nano",
    });

    const { response: streamResponse, wait: waitForStream } = await fetchWorker(
        "/v1/chat/completions",
        {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body: JSON.stringify({
                model: "openai/gpt-5-nano",
                stream: true,
                messages: [
                    {
                        role: "user",
                        content: "provider model mismatch stream",
                    },
                ],
            }),
        },
    );

    expect(streamResponse.status).toBe(200);
    expect(streamResponse.headers.get("x-model-used")).toBe(
        "openai/gpt-5-nano",
    );
    const streamBody = await streamResponse.text();
    expect(streamBody).toContain('"model":"provider-model-version"');
    expect(streamBody).not.toContain('"model":"openai-fast"');
    await waitForStream();
    expect(mocks.tinybird.state.events[1]).toMatchObject({
        modelUsed: "openai/gpt-5-nano",
    });
});

test("Sonar searches through Perplexity's Agent API and bills each search", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "perplexity/sonar",
            messages: [{ role: "user", content: "vcr sonar search" }],
            frequency_penalty: 0.5,
            web_search_options: { search_context_size: "medium" },
            search_domain_filter: ["wikipedia.org"],
            search_recency_filter: "week",
        }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    // Result-ID order, so an inline [n] is citations[n - 1].
    expect(body.citations).toEqual([
        "https://example.test/first",
        "https://example.test/second",
    ]);
    expect(body.search_results).toEqual([
        {
            url: "https://example.test/first",
            title: "First",
            snippet: "one",
            date: "2026-09-01",
            last_updated: "2026-09-21",
            source: "web",
        },
        {
            url: "https://example.test/second",
            title: "Second",
            snippet: "two",
            date: null,
            last_updated: "2026-09-22",
            source: "web",
        },
    ]);
    expect(body.usage).toMatchObject({
        prompt_tokens: 4000,
        prompt_tokens_details: { cache_write_tokens: 3500 },
        server_tool_use_details: { web_search_requests: 2 },
    });
    await wait();

    const upstream = mocks.responsesDirect.state.requests[0];
    expect(upstream.url).toBe("https://api.perplexity.ai/v1/agent");
    expect(upstream.body).toMatchObject({
        model: "perplexity/sonar",
        instructions: expect.stringContaining("[1][2]"),
        // Legacy Sonar always searched; the Agent API skips simple questions.
        tool_choice: "required",
        tools: [
            {
                type: "web_search",
                search_context_size: "medium",
                filters: {
                    search_domain_filter: ["wikipedia.org"],
                    search_recency_filter: "week",
                },
            },
        ],
    });
    expect(upstream.body).not.toHaveProperty("frequency_penalty");
    expect(upstream.body).not.toHaveProperty("web_search_options");

    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "perplexity/sonar",
        modelUsed: "perplexity/sonar",
        isBilledUsage: true,
        adjustmentCosts: { "perplexity.web_search.v1": 0.005 },
        adjustmentUnits: { "perplexity.web_search.v1": 2 },
    });
    // 4,000 input tokens (3,500 of them cache writes) at $0.25/M, 100 output
    // tokens at $2.50/M, and two searches at $2.50/1K.
    expect(mocks.tinybird.state.events[0].totalCost).toBeCloseTo(0.00625, 8);
});

test("streaming Sonar sends its sources with the finish chunk", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "perplexity/sonar",
            stream: true,
            messages: [{ role: "user", content: "vcr sonar stream" }],
        }),
    });

    expect(response.status).toBe(200);
    const chunks = (await response.text())
        .split("\n\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
    const finish = chunks.find(
        (chunk) => chunk.choices?.[0]?.finish_reason === "stop",
    );
    expect(finish.citations).toEqual([
        "https://example.test/first",
        "https://example.test/second",
    ]);
    expect(chunks.at(-1).usage).toMatchObject({
        server_tool_use_details: { web_search_requests: 2 },
    });
    await wait();

    expect(mocks.tinybird.state.events[0]).toMatchObject({
        isBilledUsage: true,
        adjustmentUnits: { "perplexity.web_search.v1": 2 },
    });
});

test("retired Sonar models answer as Sonar with web search on", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");

    for (const model of [
        "perplexity/sonar-pro",
        "sonar-reasoning-pro",
        "perplexity",
    ]) {
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: `vcr retired ${model}` }],
            }),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe("perplexity/sonar");
        await response.text();
        await wait();
    }

    for (const { body } of mocks.responsesDirect.state.requests) {
        expect(body).toMatchObject({
            model: "perplexity/sonar",
            tools: [{ type: "web_search" }],
        });
    }
});

test("Responses requests to Sonar search by default and bill each search", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "responsesDirect");

    const { response, wait } = await fetchWorker("/v1/responses", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "perplexity/sonar",
            input: "vcr sonar responses",
        }),
    });

    expect(response.status).toBe(200);
    await response.text();
    await wait();

    expect(mocks.responsesDirect.state.requests[0].body).toMatchObject({
        model: "perplexity/sonar",
        tools: [{ type: "web_search" }],
    });
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        isBilledUsage: true,
        adjustmentUnits: { "perplexity.web_search.v1": 2 },
    });
});

test("simple text lists Sonar's sources", async ({ paidApiKey, mocks }) => {
    await mocks.enable("tinybird", "responsesDirect");

    const { response } = await fetchWorker(
        "/text/vcr%20sonar%20text?model=sonar",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(
        "direct response\n\n---\nSources:\n[1] https://example.test/first\n[2] https://example.test/second\n",
    );
});

test("forwards web search options untouched to other models", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "context gpt-5-nano" }],
            web_search_options: { search_context_size: "medium" },
        }),
    });

    expect(response.status).toBe(200);
    await response.text();
    await wait();

    expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
        web_search_options: { search_context_size: "medium" },
    });
    expect(mocks.tinybird.state.events[0].adjustmentCosts).toBeUndefined();
});

test("non-stream chat completions keep moderation telemetry in generation events", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr moderated text" }],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-moderation-prompt-hate-severity")).toBe(
        "safe",
    );
    await response.arrayBuffer();
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        modelRequested: "openai/gpt-5-nano",
        moderationPromptHateSeverity: "safe",
        moderationPromptSexualSeverity: "safe",
        moderationCompletionViolenceSeverity: "medium",
        isBilledUsage: true,
    });
});

test("streaming chat completions replay through VCR", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vcr");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            stream: true,
            messages: [{ role: "user", content: "vcr chat stream" }],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await expect(response.text()).resolves.toContain("snapshot stream");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        tokenCountPromptText: 7,
        tokenCountCompletionText: 3,
        isBilledUsage: true,
    });
});

test("simple text generation uses local text generation with VCR-backed Portkey", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "vcr");

    const { response, wait } = await fetchWorker(
        "/text/vcr%20simple%20text?model=openai-fast&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toBe("snapshot text response");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        requestPath: expect.stringContaining("/text/:prompt"),
        tokenCountPromptText: 6,
        tokenCountCompletionText: 4,
        isBilledUsage: true,
    });
});

test("simple text forwards options through provider transforms once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker(
        "/text/vcr%20simple%20text?model=openai-fast&seed=-1&temperature=0.5&top_p=0.8&presence_penalty=0.2&frequency_penalty=-0.2&max_tokens=16&reasoning_effort=medium",
        { headers: { authorization: `Bearer ${paidApiKey}` } },
    );

    expect(response.status).toBe(200);
    await response.text();
    await wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
        model: "gpt-5-nano",
        max_completion_tokens: 16,
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "vcr simple text" }],
    });
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty("seed");
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty(
        "temperature",
    );
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty("top_p");
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty(
        "presence_penalty",
    );
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty(
        "frequency_penalty",
    );
});

test("chat responses preserve choices and extensions but hide private usage", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");
    const before = Math.floor(Date.now() / 1000);

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr response extensions" }],
        }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown> & {
        choices: Array<Record<string, unknown>>;
        usage: Record<string, unknown>;
        created: number;
    };
    expect(body.created).toBeGreaterThanOrEqual(before);
    expect(body.created).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(body.provider_response_option).toEqual({ trace: "kept" });
    expect(body.choices).toHaveLength(2);
    expect(body.choices[0].provider_choice_option).toBe("first-kept");
    expect(body.choices[1].provider_choice_option).toBe("second-kept");
    expect(body.usage.provider_usage_option).toEqual({ cached: 1 });
    expect(body.usage).not.toHaveProperty("cost");
    expect(body.usage).not.toHaveProperty("search_context_size");
    expect(body.usage).not.toHaveProperty("payg_credits_charged");
    expect(body.usage).not.toHaveProperty("payg_ledger_entry");
    await wait();
});

test("POST /text returns assistant content directly", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/text", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr post text" }],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toBe("snapshot post text response");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        requestPath: "/text",
        tokenCountPromptText: 8,
        tokenCountCompletionText: 5,
        isBilledUsage: true,
    });
});

test("POST /text passes through empty assistant content", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/text", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "vcr empty text" }],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    await expect(response.text()).resolves.toBe("");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        requestPath: "/text",
        tokenCountPromptText: 5,
        isBilledUsage: true,
    });
});

test("POST /text streams direct content responses", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/text", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-5-nano",
            stream: true,
            messages: [{ role: "user", content: "vcr post stream" }],
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    expect(body).toContain("snapshot stream");
    expect(body).toContain("data: [DONE]");
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        requestPath: "/text",
        tokenCountPromptText: 7,
        tokenCountCompletionText: 3,
        isBilledUsage: true,
    });
});

test("simple text keeps citations in direct content responses", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response } = await fetchWorker(
        "/text/vcr%20citations%20text?model=openai-fast&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(
        "snapshot cited response\n\n---\nSources:\n[1] https://example.test/source\n",
    );
});

test("simple text supports audio output models", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker(
        "/text/vcr%20audio%20text?model=openai-audio&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/mpeg");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.text",
        modelRequested: "openai-audio",
        tokenCountCompletionAudio: 4,
        isBilledUsage: true,
    });
});

test("chat completions leave explicit text-only modalities untouched on audio models", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: JSON.stringify({
            model: "openai/gpt-audio-mini",
            messages: [{ role: "user", content: "vcr text-only modalities" }],
            modalities: ["text"],
        }),
    });

    expect(response.status).toBe(200);
    await response.json();
    await wait();

    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
        modalities: ["text"],
    });
    expect(mocks.portkeyDirect.state.requests[0]).not.toHaveProperty("audio");
});

test("simple text prompts can include slashes", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response } = await fetchWorker(
        "/text/vcr%20slash/inside?model=openai-fast&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("snapshot slash response");
});

test.for([
    {
        primary: "openai/gpt-5-nano",
        target: "qwen/qwen3.7-plus",
        stream: false,
        packBalance: 100,
        repeatPrimary: false,
    },
    {
        primary: "openai/gpt-5-nano",
        target: "qwen/qwen3.7-plus",
        stream: true,
        packBalance: 100,
        repeatPrimary: false,
    },
    {
        primary: "qwen/qwen3.7-plus",
        target: "openai/gpt-5-nano",
        stream: false,
        packBalance: 100,
        repeatPrimary: false,
    },
    {
        primary: "x-ai/grok-4.6",
        target: "qwen/qwen3.7-plus",
        stream: false,
        packBalance: 0,
        repeatPrimary: false,
    },
    {
        primary: "openai/gpt-5-nano",
        target: "qwen/qwen3.7-plus",
        stream: false,
        packBalance: 100,
        repeatPrimary: true,
    },
] as const)(
    "caller-list billing uses the serving choice ($primary -> $target, stream=$stream, paid=$packBalance, repeat=$repeatPrimary)",
    async ({ primary, target, stream, packBalance, repeatPrimary }, {
        mocks,
    }) => {
        await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
        const caller = await createTestApiKey({
            user: { tierBalance: 100, packBalance },
            pollenBudget: 1,
        });
        const db = drizzle(env.DB);
        await env.KV.put(
            "model-stats-v3",
            JSON.stringify({
                ttl: 3600,
                value: {
                    data: [
                        { model: primary, avg_cost_usd: 0.01 },
                        { model: target, avg_cost_usd: 0.1 },
                    ],
                },
            }),
        );
        const result = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model: [
                    ...(repeatPrimary ? [primary, primary] : [primary]),
                    target,
                ].join(","),
                stream,
                messages: [
                    {
                        role: "user",
                        content: `caller-list fail ${primary} ${crypto.randomUUID()}`,
                    },
                ],
            }),
        });
        const body = await result.response.text();
        await result.wait();
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        const balance = await getUserBalance(db, caller.userId);
        const [key] = await db
            .select()
            .from(apiKeyTable)
            .where(eq(apiKeyTable.id, caller.id));
        if (packBalance === 0) {
            // The unaffordable paid-only choice is skipped, so the failure of
            // the model that ran answers.
            expect(result.response.status).toBe(503);
            expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
            expect(billed).toHaveLength(0);
            expect(balance).toEqual({ tierBalance: 100, packBalance: 0 });
            expect(key.pollenBalance).toBe(1);
            return;
        }
        expect(result.response.status).toBe(200);
        expect(body).toContain(
            stream ? "snapshot stream" : "snapshot response",
        );
        expect(mocks.portkeyDirect.state.requests).toHaveLength(
            repeatPrimary ? 3 : 2,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0].modelUsed).toBe(target);
        expect(billed[0].resolvedModelRequested).toBe(primary);
        const definition = getRegistryModelDefinition(target);
        const price = getPriceDefinitionForModel(definition);
        const charge =
            7 * (price.promptTextTokens ?? 0) +
            3 * (price.completionTextTokens ?? 0);
        expect(billed[0].totalPrice).toBeCloseTo(charge, 8);
        expect(billed[0].totalCost).toBeCloseTo(
            7 * (definition.cost.promptTextTokens ?? 0) +
                3 * (definition.cost.completionTextTokens ?? 0),
            8,
        );
        expect(balance.tierBalance).toBeCloseTo(
            100 - (definition.paidOnly ? 0 : charge),
            8,
        );
        expect(balance.packBalance).toBeCloseTo(
            packBalance - (definition.paidOnly ? charge : 0),
            8,
        );
        expect(key.pollenBalance).toBeCloseTo(1 - charge, 8);
    },
);

test("a caller-list payment refusal is not replayed to a funded caller", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
    const unfunded = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 0 },
    });
    const funded = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
    });
    const body = JSON.stringify({
        model: "openai-fast,qwen3.7-plus",
        messages: [
            {
                role: "user",
                content: `caller-list fail gpt-5-nano ${crypto.randomUUID()}`,
            },
        ],
    });
    const bindings = withInlineGenerationCoordinator(env);
    const results = await Promise.all(
        [unfunded, funded].map((caller) =>
            fetchWorker(
                "/v1/chat/completions",
                {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${caller.key}`,
                    },
                    body,
                },
                bindings,
            ),
        ),
    );
    // Text routes answer the refusal as a chat reply that links the fix.
    const [refused, served] = await Promise.all(
        results.map(async (result) => {
            const text = await result.response.text();
            await result.wait();
            return { status: result.response.status, text };
        }),
    );
    expect(refused.status).toBe(200);
    expect(refused.text).toContain("/top-up?ref=agent_low_balance_topup");
    expect(served.status).toBe(200);
    expect(served.text).toContain("snapshot response");
    expect(mocks.portkeyDirect.state.requests).toHaveLength(2);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
});

test("caller-list skips a choice over a finite key budget", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
    const caller = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
        pollenBudget: 0.04,
    });
    await env.KV.put(
        "model-stats-v3",
        JSON.stringify({
            ttl: 3600,
            value: {
                data: [
                    { model: "openai/gpt-5-nano", avg_cost_usd: 0.01 },
                    { model: "qwen/qwen3.7-plus", avg_cost_usd: 0.1 },
                ],
            },
        }),
    );
    const result = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai-fast,qwen3.7-plus",
            messages: [
                {
                    role: "user",
                    content: `caller-list fail gpt-5-nano ${crypto.randomUUID()}`,
                },
            ],
        }),
    });
    // The first choice runs and fails; the second is over budget and skipped.
    expect(result.response.status).toBe(503);
    await result.wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
    const db = drizzle(env.DB);
    const [key] = await db
        .select()
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, caller.id));
    expect(key.pollenBalance).toBe(0.04);
    expect(await getUserBalance(db, caller.userId)).toEqual({
        tierBalance: 100,
        packBalance: 100,
    });
});

test("caller-list answers the first refusal when no choice is affordable", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
    const caller = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 0 },
        pollenBudget: 1,
    });
    const result = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai-fast,qwen3.7-plus",
            // JSON output gets the plain HTTP error instead of a chat notice.
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "user",
                    content: `caller-list none ${crypto.randomUUID()}`,
                },
            ],
        }),
    });
    expect(result.response.status).toBe(402);
    expect(await result.response.json()).toMatchObject({
        error: {
            code: "INSUFFICIENT_BALANCE",
            fixUrl: "https://enter.pollinations.ai/top-up?ref=agent_low_balance_topup",
        },
    });
    await result.wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(0);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
    expect(mocks.tinybird.state.events).toContainEqual(
        expect.objectContaining({
            responseStatus: 402,
            errorResponseCode: "INSUFFICIENT_BALANCE",
            isBilledUsage: false,
            totalPrice: 0,
        }),
    );
    const db = drizzle(env.DB);
    const [key] = await db
        .select()
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, caller.id));
    expect(key.pollenBalance).toBe(1);
    expect(await getUserBalance(db, caller.userId)).toEqual({
        tierBalance: 0,
        packBalance: 0,
    });
});

test.for([false, true])(
    "caller-list skips an unaffordable first choice for one it can afford (stream=%s)",
    async (stream, { mocks }) => {
        await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
        const caller = await createTestApiKey({
            user: { tierBalance: 100, packBalance: 0 },
            pollenBudget: 1,
        });
        await env.KV.put(
            "model-stats-v3",
            JSON.stringify({
                ttl: 3600,
                value: {
                    data: [
                        { model: "x-ai/grok-4.6", avg_cost_usd: 0.01 },
                        { model: "qwen/qwen3.7-plus", avg_cost_usd: 0.1 },
                    ],
                },
            }),
        );
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model: "qwen3.7-plus,grok-4.6",
                stream,
                messages: [
                    {
                        role: "user",
                        content: `caller-list skip ${crypto.randomUUID()}`,
                    },
                ],
            }),
        });
        const body = await response.text();
        await wait();

        // The paid-only first choice is skipped without calling its provider.
        expect(response.status).toBe(200);
        expect(body).toContain(
            stream ? "snapshot stream" : "snapshot response",
        );
        expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
        expect(mocks.portkeyDirect.state.requests[0]).toMatchObject({
            model: "grok-4.6",
        });
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0].modelUsed).toBe("x-ai/grok-4.6");
        const db = drizzle(env.DB);
        const balance = await getUserBalance(db, caller.userId);
        expect(balance.packBalance).toBe(0);
        expect(balance.tierBalance).toBeCloseTo(100 - billed[0].totalPrice, 8);
    },
);

test("caller-list cannot reach a disallowed choice through its internal fallback", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect", "responsesDirect");
    const caller = await createTestApiKey({
        user: { packBalance: 100 },
        allowedModels: ["openai/gpt-5-nano"],
    });
    const result = await fetchWorker("/v1/chat/completions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${caller.key}`,
        },
        body: JSON.stringify({
            model: "openai-fast,perplexity/sonar",
            messages: [
                {
                    role: "user",
                    content: `caller-list fail gpt-5-nano ${crypto.randomUUID()}`,
                },
            ],
        }),
    });
    expect(result.response.status).toBe(503);
    await result.response.text();
    await result.wait();
    expect(mocks.portkeyDirect.state.requests).toHaveLength(1);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
});

test("a comma-separated model list serves with its first entry", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "portkeyDirect");

    const { response, wait } = await fetchWorker(
        "/text/vcr%20model%20list?model=openai-fast,openai&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-requested")).toBe("openai/gpt-5-nano");
    await response.text();
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "openai-fast,openai",
        resolvedModelRequested: "openai/gpt-5-nano",
        modelUsed: "openai/gpt-5-nano",
        responseStatus: 200,
        fallbackUsed: false,
        isFinal: true,
    });
});

test.for([
    ["openai/gpt-6.2-astra", "responsesDirect", 1],
    // Azure DataZone is still available to Quest callers before direct xAI.
    ["x-ai/grok-4.7", "portkeyDirect", 2],
] as const)(
    "%s tries only Quest-eligible routes before explaining the paid backup",
    async ([model, provider, attempts], { mocks }) => {
        // Today's Quest backup budget is spent.
        await recordQuestBackupSpend(drizzle(env.DB), QUEST_BACKUP_DAILY_CAP);
        await mocks.enable("tinybird", provider);
        mocks[provider].state.failStatus = 503;
        const caller = await createTestApiKey({
            user: { tierBalance: 100, packBalance: 0 },
        });
        const { response, wait } = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${caller.key}`,
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: crypto.randomUUID() }],
            }),
        });
        const body = await response.text();
        expect(response.status, body).toBe(503);
        expect(body).toContain("backup route needs paid credit");
        expect(body).toContain("charges your paid balance");
        expect(body).toContain("/top-up");
        await wait();
        expect(mocks[provider].state.requests).toHaveLength(attempts);
        expect(
            mocks.tinybird.state.events.some((event) => event.isBilledUsage),
        ).toBe(false);
    },
);

test.for([
    ["a Quest-only key", true, 1, "/edit-key"],
    ["insufficient paid credit", false, 0.00000001, "/top-up"],
] as const)(
    "%s skips DeepInfra before dispatch",
    async ([, questPollenOnly, packBalance, fix], { mocks }) => {
        // Today's Quest backup budget is spent.
        await recordQuestBackupSpend(drizzle(env.DB), QUEST_BACKUP_DAILY_CAP);
        const existing = await env.KV.list({
            prefix: "image:server:test:flux:",
        });
        await Promise.all(existing.keys.map((k) => env.KV.delete(k.name)));
        await mocks.enable("tinybird", "deepInfra");
        const { key, userId } = await createTestApiKey({
            questPollenOnly,
            user: { tierBalance: 100, packBalance },
        });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const { response, wait } = await fetchWorker(
            "/image/quest%20backup?model=flux&width=1280&height=720&seed=42",
            { headers: { authorization: `Bearer ${key}` } },
        );
        expect(response.status).toBe(503);
        const { error } = await response.json<{
            error: { message: string; fixUrl: string };
        }>();
        expect(error.message).toContain("backup route needs paid credit");
        expect(error.fixUrl).toContain(fix);
        await wait();
        expect(mocks.deepInfra.state.requests).toHaveLength(0);
        expect(mocks.tinybird.state.events.some((e) => e.isBilledUsage)).toBe(
            false,
        );
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
    },
);

test("flux charges the paid balance on DeepInfra once the Quest backup budget is spent", async ({
    mocks,
}) => {
    await recordQuestBackupSpend(drizzle(env.DB), QUEST_BACKUP_DAILY_CAP);
    const existing = await env.KV.list({ prefix: "image:server:test:flux:" });
    await Promise.all(existing.keys.map((k) => env.KV.delete(k.name)));
    await mocks.enable("tinybird", "deepInfra");
    const { key, userId } = await createTestApiKey({
        allowedModels: ["black-forest-labs/flux.1-schnell"],
        user: { tierBalance: 100, packBalance: 0.01 },
    });

    const { response, wait } = await fetchWorker(
        "/image/vcr%20red%20square?model=flux&width=1280&height=720&seed=42",
        {
            headers: { authorization: `Bearer ${key}` },
        },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-requested")).toBe(
        "black-forest-labs/flux.1-schnell",
    );
    expect(response.headers.get("x-model-used")).toBe(
        "black-forest-labs/flux.1-schnell:deepinfra",
    );
    expect(response.headers.get("x-fallback-target")).toBe("config.targets[1]");
    expect(response.headers.get("x-image-dimensions")).toBe("1x1");
    await response.arrayBuffer();
    await wait();

    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.tierBalance).toBe(100);
    expect(balance.packBalance).toBeLessThan(0.01);
    expect(balance.packBalance).toBeCloseTo(
        0.01 - mocks.tinybird.state.events[1].totalPrice,
        8,
    );
    expect(mocks.deepInfra.state.requests).toEqual([
        {
            prompt: "vcr red square",
            width: 1280,
            height: 720,
            num_images: 1,
            num_inference_steps: 4,
            seed: 42,
        },
    ]);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        modelRequested: "flux",
        resolvedModelRequested: "black-forest-labs/flux.1-schnell",
        modelUsed: "black-forest-labs/flux.1-schnell",
        modelProviderUsed: "vast",
        responseStatus: 503,
        isFinal: false,
        isBilledUsage: false,
    });
    expect(mocks.tinybird.state.events[1]).toMatchObject({
        eventType: "generate.image",
        modelRequested: "flux",
        resolvedModelRequested: "black-forest-labs/flux.1-schnell",
        modelUsed: "black-forest-labs/flux.1-schnell:deepinfra",
        modelProviderUsed: "deepinfra",
        responseStatus: 200,
        fallbackUsed: true,
        selectedMeterSlug: "v1:meter:pack",
        isFinal: true,
        isBilledUsage: true,
    });
});

test("fallback-only provider routes cannot be called directly", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "deepInfra");
    const { response, wait } = await fetchWorker(
        "/image/test?model=black-forest-labs/flux.1-schnell:deepinfra",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message:
                'Invalid model or alias: "black-forest-labs/flux.1-schnell:deepinfra". Must be a valid model name or alias.',
        },
    });
    await wait();

    expect(mocks.deepInfra.state.requests).toHaveLength(0);
});

test("OpenAI image generation returns token usage and preserves produced dimensions in cache", async ({
    paidApiKey,
    mocks,
}) => {
    const existing = await env.KV.list({ prefix: "image:server:test:flux:" });
    await Promise.all(existing.keys.map((k) => env.KV.delete(k.name)));
    const { response: registerResponse } = await fetchWorker("/register", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${env.PLN_GPU_TOKEN}`,
        },
        body: JSON.stringify({
            url: `https://${imageBackendHost}`,
            type: "flux",
        }),
    });
    expect(registerResponse.status).toBe(200);
    await mocks.enable("tinybird", "imageBackend");

    const generate = (
        response_format: "b64_json" | "url",
        output_format?: "png",
    ) =>
        fetchWorker("/v1/images/generations", {
            method: "POST",
            headers: {
                authorization: `Bearer ${paidApiKey}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "black-forest-labs/flux.1-schnell",
                prompt: "vcr red square",
                size: "1280x720",
                seed: 42,
                response_format,
                output_format,
            }),
        });
    const { response, wait } = await generate("b64_json");

    expect(response.status).toBe(200);
    expect(response.headers.get("x-cache")).toBe("MISS");
    expect(response.headers.get("x-cache-type")).toBeNull();
    expect(response.headers.get("x-image-dimensions")).toBe("1x1");
    await expect(response.json()).resolves.toMatchObject({
        data: [{ b64_json: expect.any(String), media_type: "image/jpeg" }],
        usage: {
            input_tokens: 0,
            output_tokens: 1,
            total_tokens: 1,
            input_tokens_details: {
                text_tokens: 0,
                image_tokens: 0,
            },
        },
    });
    await wait();

    const cached = await generate("url");
    expect(cached.response.status).toBe(200);
    expect(cached.response.headers.get("x-cache")).toBe("HIT");
    expect(cached.response.headers.get("x-image-dimensions")).toBe("1x1");
    await expect(cached.response.json()).resolves.toMatchObject({
        data: [{ url: expect.any(String) }],
    });
    await cached.wait();

    const png = await generate("b64_json", "png");
    expect(png.response.status).toBe(200);
    expect(png.response.headers.get("x-cache")).toBe("MISS");
    const {
        data: [item],
    } = await png.response.json<{
        data: { b64_json: string; media_type: string }[];
    }>();
    expect(item.media_type).toBe("image/png");
    const bytes = Buffer.from(item.b64_json, "base64");
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    await png.wait();
    const repeat = await generate("b64_json", "png");
    expect(repeat.response.headers.get("x-cache")).toBe("HIT");
    await expect(repeat.response.json()).resolves.toMatchObject({
        data: [item],
    });
    await repeat.wait();
});

test.for(
    ["openai/gpt-image-2", "tongyi-mai/z-image-turbo"].flatMap((model) =>
        ["GET", "POST"].flatMap((method) =>
            ["transparent", "background"].map((parameter) => ({
                model,
                method,
                parameter,
            })),
        ),
    ),
)(
    "$model $method $parameter rejects transparent backgrounds with 400",
    async ({ model, method, parameter }, { paidApiKey, mocks }) => {
        await mocks.enable("tinybird");

        const transparent =
            parameter === "background"
                ? { background: "transparent" }
                : { transparent: true };
        const url =
            method === "POST"
                ? "/v1/images/generations"
                : `/image/transparent?model=${model}&${parameter}=${parameter === "background" ? "transparent" : "true"}`;
        const { response, wait } = await fetchWorker(url, {
            method,
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${paidApiKey}`,
            },
            body:
                method === "POST"
                    ? JSON.stringify({
                          model,
                          prompt: "transparent",
                          ...transparent,
                      })
                    : undefined,
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            success: false,
            error: {
                code: "BAD_REQUEST",
                message: `Invalid parameters: Transparent backgrounds are not supported by ${model}.`,
            },
        });
        await wait();

        expect(mocks.tinybird.state.events).toHaveLength(1);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            eventType: "generate.image",
            modelRequested: model,
            responseStatus: 400,
        });
    },
);

test.for([
    [
        "image=https%3A%2F%2Fgpt-reference.test%2Fref.png",
        "does not accept image input",
    ],
    ["transparent=true", "Transparent backgrounds are not supported"],
])(
    "caller-list alternatives preserve the requested image capabilities (%s)",
    async ([query, message], { mocks }) => {
        await mocks.enable("tinybird", "gptImage", "deepInfra");
        const { key } = await createTestApiKey({ user: { packBalance: 100 } });
        const result = await fetchWorker(
            `/image/caller-capability-${crypto.randomUUID()}?model=gpt-image-2,flux&${query}`,
            { headers: { authorization: `Bearer ${key}` } },
        );
        expect(result.response.status).toBe(400);
        expect(await result.response.text()).toContain(message);
        await result.wait();
        expect(mocks.deepInfra.state.requests).toHaveLength(0);
        expect(mocks.gptImage.state.openAIRequests).toHaveLength(0);
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
    },
);

// 429: rate limited. 404: Azure lost the deployment (DeploymentNotFound).
// 403: Azure blocked the resource. 500 and 524: Azure failed or timed out.
test.for([429, 404, 403, 500, 524])(
    "gpt-image-2 falls back to OpenAI direct on an Azure %i",
    async (azureStatus, { mocks }) => {
        await mocks.enable("tinybird", "gptImage");
        mocks.gptImage.state.azureStatus = azureStatus;
        const { key } = await createTestApiKey({
            allowedModels: ["openai/gpt-image-2"],
            user: { packBalance: 100 },
        });

        const { response, wait } = await fetchWorker(
            `/image/fallback%20probe%20${azureStatus}?model=gpt-image-2&quality=low&seed=9347`,
            { headers: { authorization: `Bearer ${key}` } },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-requested")).toBe(
            "openai/gpt-image-2",
        );
        expect(response.headers.get("x-model-used")).toBe(
            "openai/gpt-image-2:openai",
        );
        expect(response.headers.get("x-fallback-target")).toBe(
            "config.targets[1]",
        );
        await response.arrayBuffer();
        await wait();

        expect(mocks.gptImage.state.openAIRequests).toEqual([
            expect.objectContaining({ model: "gpt-image-2" }),
        ]);
        expect(mocks.tinybird.state.events).toHaveLength(2);
        expect(mocks.tinybird.state.events[0]).toMatchObject({
            modelUsed: "openai/gpt-image-2",
            modelProviderUsed: "azure",
            responseStatus: remapUpstreamStatus(azureStatus),
            isFinal: false,
        });
        expect(mocks.tinybird.state.events[1]).toMatchObject({
            modelUsed: "openai/gpt-image-2:openai",
            modelProviderUsed: "openai",
            responseStatus: 200,
            fallbackUsed: true,
            isFinal: true,
            isBilledUsage: true,
        });
    },
);

test("gpt-image-2 tries its fallback when the reference image host is over capacity", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "gptImage");
    const { key } = await createTestApiKey({
        allowedModels: ["openai/gpt-image-2"],
        user: { packBalance: 100 },
    });
    const { response, wait } = await fetchWorker(
        "/image/image-host-capacity?model=gpt-image-2&quality=low&width=1024&height=1024&image=https%3A%2F%2Fgpt-reference.test%2Finput.png&seed=9350",
        { headers: { authorization: `Bearer ${key}` } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "openai/gpt-image-2:openai",
    );
    expect(response.headers.get("x-fallback-target")).toBe("config.targets[1]");
    await response.arrayBuffer();
    await wait();
    expect(mocks.gptImage.state.imageHostRequests).toBe(2);
    expect(mocks.gptImage.state.openAIRequests).toHaveLength(1);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        // Failed-attempt telemetry maps the image host's 429 to a gateway failure.
        responseStatus: 502,
        isFinal: false,
        isBilledUsage: false,
    });
    expect(mocks.tinybird.state.events[1]).toMatchObject({
        responseStatus: 200,
        fallbackUsed: true,
        isFinal: true,
        isBilledUsage: true,
    });
});

test("gpt-image-2 does not retry a dead reference image link on OpenAI", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "gptImage");
    const { key } = await createTestApiKey({
        allowedModels: ["openai/gpt-image-2"],
        user: { packBalance: 100 },
    });
    const { response, wait } = await fetchWorker(
        "/image/dead-reference?model=gpt-image-2&quality=low&width=1024&height=1024&image=https%3A%2F%2Fgpt-dead-reference.test%2Finput.png&seed=9351",
        { headers: { authorization: `Bearer ${key}` } },
    );
    expect(response.status).toBe(400);
    await response.arrayBuffer();
    await wait();
    expect(mocks.gptImage.state.imageHostRequests).toBe(1);
    expect(mocks.gptImage.state.openAIRequests).toHaveLength(0);
});

test("the sana alias routes to the dreamshaper pool and records its flat price", async ({
    mocks,
}) => {
    // DreamShaper is reserved for the Classic API's account
    const { key: classicApiKey } = await createTestApiKey({
        // Above the account's refill line, so no refill runs
        user: {
            id: INTERNAL_AUTOMATION_USER_ID,
            tierBalance: 50,
            packBalance: 50,
        },
    });
    const existing = await env.KV.list({ prefix: "image:server:test:sana:" });
    await Promise.all(existing.keys.map((k) => env.KV.delete(k.name)));

    // pool key is still "sana" so workers can register before this deploys
    const { response: registerResponse } = await fetchWorker("/register", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${env.PLN_GPU_TOKEN}`,
        },
        body: JSON.stringify({
            url: `https://${imageBackendHost}`,
            type: "sana",
        }),
    });
    expect(registerResponse.status).toBe(200);
    await mocks.enable("tinybird", "imageBackend");

    // Requested as "sana" on purpose: the Classic image API calls it by this
    // old name.
    const { response, wait } = await fetchWorker(
        "/image/fast%20flower?model=sana&width=512&height=512&seed=42",
        {
            headers: { authorization: `Bearer ${classicApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-model-used")).toBe(
        "lykon/dreamshaper-8-lcm",
    );
    await response.arrayBuffer();
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        // analytics keep the name the caller actually used
        modelRequested: "sana",
        modelUsed: "lykon/dreamshaper-8-lcm",
        tokenCountCompletionImage: 1,
        tokenPriceCompletionImage: 0.0001,
        isBilledUsage: true,
    });
});

test("image backend validation errors return client-facing 400", async ({
    paidApiKey,
    mocks,
}) => {
    const existing = await env.KV.list({ prefix: "image:server:test:zimage:" });
    await Promise.all(existing.keys.map((k) => env.KV.delete(k.name)));

    const { response: registerResponse } = await fetchWorker("/register", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${env.PLN_GPU_TOKEN}`,
        },
        body: JSON.stringify({
            url: `https://${imageBackendHost}`,
            type: "zimage",
        }),
    });
    expect(registerResponse.status).toBe(200);
    await mocks.enable("tinybird", "imageBackend");

    const { response, wait } = await fetchWorker(
        "/image/too%20small?model=zimage&width=280&height=220&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Image backend rejected request with status 422",
            details: {
                upstreamStatus: 422,
                upstreamBody: JSON.stringify({
                    detail: [
                        {
                            type: "greater_than_equal",
                            loc: ["body", "height"],
                            msg: "Input should be greater than or equal to 256",
                            input: 220,
                            ctx: { ge: 256 },
                        },
                    ],
                }),
            },
        },
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        modelRequested: "zimage",
        responseStatus: 400,
    });

    const { response: detailResponse, wait: waitDetail } = await fetchWorker(
        "/image/detail%20string?model=zimage&width=280&height=280&seed=42",
        {
            headers: { authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(detailResponse.status).toBe(400);
    await expect(detailResponse.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Image backend rejected request with status 422",
            details: {
                upstreamStatus: 422,
                upstreamBody: JSON.stringify({ detail: "prompt is too long" }),
            },
        },
    });
    await waitDetail();

    expect(mocks.tinybird.state.events).toHaveLength(2);
    expect(mocks.tinybird.state.events[1]).toMatchObject({
        eventType: "generate.image",
        modelRequested: "zimage",
        responseStatus: 400,
    });

    const { response: provider400Response, wait: waitProvider400 } =
        await fetchWorker(
            "/image/plain%20upstream%20400?model=zimage&width=280&height=280&seed=42",
            {
                headers: { authorization: `Bearer ${paidApiKey}` },
            },
        );

    expect(provider400Response.status).toBe(400);
    await expect(provider400Response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Image backend rejected request with status 400",
            details: {
                upstreamStatus: 400,
                upstreamBody: JSON.stringify({
                    message: "missing provider key",
                }),
            },
        },
    });
    await waitProvider400();

    expect(mocks.tinybird.state.events).toHaveLength(3);
    expect(mocks.tinybird.state.events[2]).toMatchObject({
        eventType: "generate.image",
        modelRequested: "zimage",
        responseStatus: 400,
    });

    // An empty upstream body still carries the backend status in the message.
    const { response: emptyBody400Response, wait: waitEmptyBody400 } =
        await fetchWorker(
            "/image/empty%20body%20400?model=zimage&width=280&height=280&seed=42",
            {
                headers: { authorization: `Bearer ${paidApiKey}` },
            },
        );

    expect(emptyBody400Response.status).toBe(400);
    await expect(emptyBody400Response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Image backend rejected request with status 400",
        },
    });
    await waitEmptyBody400();
});

test("refused large JSON image edits return tracked 400", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");

    // Over 1 MiB, so Media reads it; the data URL is not valid base64.
    const body = JSON.stringify({
        model: "bytedance/seedream-4.0",
        prompt: "make it blue",
        image: `data:image/png;base64,${"A".repeat(1024 * 1024)}!`,
    });
    const { response, wait } = await fetchWorker("/v1/images/edits", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "content-length": String(body.length),
            authorization: `Bearer ${paidApiKey}`,
        },
        body,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        error: { message: "Invalid inline image data URL" },
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        responseStatus: 400,
        modelRequested: "bytedance/seedream-4.0",
    });
});

test("a refused image edit is attributed to the requested model", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const form = new FormData();
    form.set("model", "bytedance/seedream-4.0");
    form.set("prompt", new Blob(["make it blue"]), "prompt.txt");
    const { response, wait } = await fetchWorker("/v1/images/edits", {
        method: "POST",
        headers: { authorization: `Bearer ${paidApiKey}` },
        body: form,
    });

    expect(response.status).toBe(400);
    await wait();
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        responseStatus: 400,
        modelRequested: "bytedance/seedream-4.0",
    });
});

test("malformed image edit multipart bodies return tracked 400", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const malformedMultipart = [
        "--bad",
        "Content-Disposition: form-data",
        "",
        "value",
        "--bad--",
        "",
    ].join("\r\n");

    const { response, wait } = await fetchWorker("/v1/images/edits", {
        method: "POST",
        headers: {
            "content-type": "multipart/form-data; boundary=bad",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: malformedMultipart,
    });

    // RFC 7578 requires a name on every part.
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Multipart part has no field name",
        },
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        responseStatus: 400,
    });
});

test("image edit bodies that are neither JSON nor multipart return tracked 400", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const { response, wait } = await fetchWorker("/v1/images/edits", {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: "prompt=cat&image=https%3A%2F%2Fexample.com%2Fcat.png",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Send a JSON or multipart/form-data body",
        },
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.image",
        responseStatus: 400,
        modelRequested: "openai/gpt-image-1-mini",
    });
});

test("malformed audio transcription multipart bodies return tracked 400", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const malformedMultipart = [
        "--bad",
        "Content-Disposition: form-data",
        "",
        "value",
        "--bad--",
        "",
    ].join("\r\n");

    const { response, wait } = await fetchWorker("/v1/audio/transcriptions", {
        method: "POST",
        headers: {
            "content-type": "multipart/form-data; boundary=bad",
            authorization: `Bearer ${paidApiKey}`,
        },
        body: malformedMultipart,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        success: false,
        error: {
            code: "BAD_REQUEST",
            message: "Invalid multipart form data",
        },
    });
    await wait();

    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        eventType: "generate.audio",
        responseStatus: 400,
    });
});
