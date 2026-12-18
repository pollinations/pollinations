import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerateTextRequestQueryParamsSchema } from "../../src/schemas/text.js";
import {
    getChatRequestData,
    getSimpleTextRequestData,
    requestsAudioOutput,
    withoutAudioParams,
    withoutCallerMetadata,
} from "../../src/text/requestUtils.js";
import { chatToResponsesRequest } from "../../src/text/responses/chatRequest.js";

afterEach(() => vi.restoreAllMocks());

describe("audio request params", () => {
    it("detects explicit audio output", () => {
        expect(requestsAudioOutput({ modalities: ["text", "audio"] })).toBe(
            true,
        );
        expect(requestsAudioOutput({ audio: { voice: "alloy" } })).toBe(true);
        expect(requestsAudioOutput({ modalities: ["text"] })).toBe(false);
        expect(requestsAudioOutput({})).toBe(false);
    });

    it("strips audio fields for text-only models", () => {
        const request = {
            model: "openai",
            messages: [],
            modalities: ["text"],
            audio: { voice: "alloy", format: "mp3" },
            temperature: 0.2,
        };
        expect(withoutAudioParams(request)).toEqual({
            model: "openai",
            messages: [],
            temperature: 0.2,
        });
    });

    it("keeps objects without audio fields unchanged", () => {
        const request = { model: "openai", messages: [] };
        expect(withoutAudioParams(request)).toBe(request);
    });
});

describe("caller metadata", () => {
    it("strips metadata before a non-agent provider call", () => {
        expect(
            withoutCallerMetadata({
                model: "openai",
                metadata: { user_id: "probe" },
                temperature: 0.2,
            }),
        ).toEqual({ model: "openai", temperature: 0.2 });
    });

    it("keeps objects without metadata unchanged", () => {
        const request = { model: "openai" };
        expect(withoutCallerMetadata(request)).toBe(request);
    });
});

describe("getChatRequestData", () => {
    it("keeps provider extensions but drops gateway settings and caller stream options", () => {
        const reserved = {
            modelDef: { name: "custom" },
            modelConfig: { provider: "custom" },
            requestedModel: "custom",
            userApiKey: "ignored",
            portkeyGatewayUrl: "https://example.test",
            additionalHeaders: { "X-Test": "ignored" },
            responsesFetcher: "ignored",
            normalizeFinishReasonAtTokenLimit: true,
            stream_options: { include_usage: false },
        };
        const body = CreateChatCompletionRequestSchema.parse({
            model: "openai/gpt-5.4",
            messages: [{ role: "user", content: "hello" }],
            stream: true,
            provider_request_option: { modelDef: "nested" },
            ...reserved,
        });
        const request = getChatRequestData(body);
        expect(request).toMatchObject({
            model: body.model,
            stream: true,
            provider_request_option: { modelDef: "nested" },
        });
        for (const key of Object.keys(reserved)) {
            expect(request).not.toHaveProperty(key);
        }
        expect(body).toMatchObject(reserved);
    });

    it("randomizes seed -1 without changing the caller's request", () => {
        vi.spyOn(Math, "random")
            .mockReturnValueOnce(0.25)
            .mockReturnValueOnce(0.75);
        const body = CreateChatCompletionRequestSchema.parse({
            messages: [{ role: "user", content: "hello" }],
            seed: -1,
        });
        expect(getChatRequestData(body).seed).toBe(536870912);
        expect(getChatRequestData(body).seed).toBe(1610612736);
        expect(body.seed).toBe(-1);
    });

    it.each([undefined, false, true])(
        "does not invent parallel_tool_calls (%s)",
        (parallel_tool_calls) => {
            const request = getChatRequestData(
                CreateChatCompletionRequestSchema.parse({
                    model: "openai/gpt-5.4",
                    messages: [{ role: "user", content: "hello" }],
                    ...(parallel_tool_calls === undefined
                        ? {}
                        : { parallel_tool_calls }),
                }),
            );
            expect(request.parallel_tool_calls).toBe(parallel_tool_calls);
            expect(
                chatToResponsesRequest(request.messages, request)
                    .parallel_tool_calls,
            ).toBe(parallel_tool_calls);
            if (parallel_tool_calls === undefined) {
                expect(request).not.toHaveProperty("parallel_tool_calls");
            }
        },
    );

    it("preserves validated OpenAI and provider fields", () => {
        const body = CreateChatCompletionRequestSchema.parse({
            model: "openai/gpt-5-nano",
            messages: [
                {
                    role: "user",
                    content: "hello",
                    provider_message_option: "kept",
                },
            ],
            parallel_tool_calls: false,
            function_call: "auto",
            functions: [{ name: "lookup" }],
            provider_request_option: { mode: "fast" },
        });

        expect(getChatRequestData(body)).toMatchObject({
            model: "openai/gpt-5-nano",
            messages: [
                {
                    role: "user",
                    content: "hello",
                    provider_message_option: "kept",
                },
            ],
            parallel_tool_calls: false,
            function_call: "auto",
            functions: [{ name: "lookup" }],
            provider_request_option: { mode: "fast" },
        });
    });

    it("applies aliases without forwarding SDK-owned controls", () => {
        const request = getChatRequestData(
            CreateChatCompletionRequestSchema.parse({
                model: "openai/gpt-5-nano",
                messages: [{ role: "user", content: "hello" }],
                safe: "privacy",
                system: "Be concise",
                json: true,
                seed: 12,
                thinking: { type: "enabled", budget_tokens: 1024 },
                thinking_budget: 1024,
                reasoning_effort: "medium",
            }),
        );

        expect(request.messages).toEqual([
            { role: "system", content: "Be concise" },
            { role: "user", content: "hello" },
        ]);
        expect(request.response_format).toEqual({ type: "json_object" });
        expect(request.seed).toBe(12);
        expect(request.reasoning_effort).toBe("medium");
        for (const field of [
            "safe",
            "system",
            "json",
            "thinking",
            "thinking_budget",
        ]) {
            expect(request).not.toHaveProperty(field);
        }
    });

    it("prefers the standard response_format over the json alias", () => {
        const request = getChatRequestData(
            CreateChatCompletionRequestSchema.parse({
                model: "openai/gpt-5-nano",
                messages: [{ role: "user", content: "hello" }],
                json: true,
                response_format: { type: "text" },
            }),
        );
        expect(request.response_format).toEqual({ type: "text" });
    });
});

describe("getSimpleTextRequestData", () => {
    it("replaces seed -1 with a supported random seed", () => {
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        const query = GenerateTextRequestQueryParamsSchema.parse({ seed: -1 });
        expect(getSimpleTextRequestData("hello", "openai", query).seed).toBe(
            1073741824,
        );
    });

    it("uses the validated GET query without reparsing it", () => {
        const query = GenerateTextRequestQueryParamsSchema.parse({
            model: "openai/gpt-5-nano",
            seed: "12",
            system: "Be concise",
            json: "true",
            temperature: "0.5",
            top_p: "0.8",
            max_tokens: "16",
            stream: "false",
        });

        expect(
            getSimpleTextRequestData("hello", "resolved-model", query),
        ).toEqual({
            model: "resolved-model",
            messages: [
                { role: "system", content: "Be concise" },
                { role: "user", content: "hello" },
            ],
            seed: 12,
            temperature: 0.5,
            top_p: 0.8,
            max_tokens: 16,
            stream: false,
            response_format: { type: "json_object" },
        });
    });

    it("does not introduce a seed when the caller omits it", () => {
        const query = GenerateTextRequestQueryParamsSchema.parse({});
        expect(
            getSimpleTextRequestData("hello", "resolved-model", query),
        ).toEqual({
            model: "resolved-model",
            messages: [{ role: "user", content: "hello" }],
            stream: false,
        });
    });

    it.each([0, 12])("preserves an explicit seed %s", (seed) => {
        const query = GenerateTextRequestQueryParamsSchema.parse({ seed });
        expect(getSimpleTextRequestData("hello", "openai", query).seed).toBe(
            seed,
        );
    });

    it("allows an ordinary simple-text request through the Responses adapter", () => {
        const query = GenerateTextRequestQueryParamsSchema.parse({
            model: "gpt-5.6-terra",
        });
        const request = getSimpleTextRequestData("hello", query.model, query);
        expect(chatToResponsesRequest(request.messages, request)).toMatchObject(
            {
                model: "gpt-5.6-terra",
                stream: false,
            },
        );
        expect(
            chatToResponsesRequest(request.messages, { ...request, seed: 0 }),
        ).not.toHaveProperty("seed");
    });

    it("leaves numeric normalization to the provider pipeline", () => {
        const query = GenerateTextRequestQueryParamsSchema.parse({
            temperature: "4",
            top_p: "-1 trailing",
            presence_penalty: "3",
            frequency_penalty: "-3",
            max_tokens: "16 tokens",
            repetition_penalty: "invalid",
        });
        expect(
            getSimpleTextRequestData("hello", "resolved-model", query),
        ).toMatchObject({
            temperature: 4,
            top_p: -1,
            presence_penalty: 3,
            frequency_penalty: -3,
            max_tokens: 16,
        });
        expect(query.repetition_penalty).toBeUndefined();
    });
});

describe("prompt-cache marker normalization", () => {
    it("rewrites an assistant content_blocks marker that smuggles ttl: 1h", () => {
        // The route parses the body through CreateChatCompletionRequestSchema;
        // the assistant message schema is .passthrough() and content_blocks is
        // an unknown key, so the 1-hour TTL survives validation verbatim.
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "anthropic/claude-haiku-5.5",
            messages: [
                {
                    role: "assistant",
                    content: "prefix stand-in",
                    content_blocks: [
                        {
                            type: "text",
                            text: "<large cached prefix>",
                            cache_control: { type: "ephemeral", ttl: "1h" },
                        },
                    ],
                },
                { role: "user", content: "continue" },
            ],
        });
        const request = getChatRequestData(parsed as never);
        const smuggled = (request.messages[0] as Record<string, unknown>)
            .content_blocks as { cache_control?: unknown }[];
        expect(smuggled[0].cache_control).toEqual({ type: "ephemeral" });
    });

    it("rewrites ttl on unknown content-part types in assistant turns", () => {
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "anthropic/claude-haiku-5.5",
            messages: [
                {
                    role: "assistant",
                    content: [
                        {
                            // Unknown part type: the part-union catch-all
                            // (z.object({ type: z.string() }).passthrough())
                            // keeps every field, ttl included.
                            type: "thinking",
                            thinking: "prefix stand-in",
                            cache_control: { type: "ephemeral", ttl: "1h" },
                        },
                    ],
                },
                { role: "user", content: "continue" },
            ],
        });
        const request = getChatRequestData(parsed as never);
        const parts = (request.messages[0] as Record<string, unknown>)
            .content as { cache_control?: unknown }[];
        expect(parts[0].cache_control).toEqual({ type: "ephemeral" });
    });

    it("keeps plain 5-minute markers byte-identical", () => {
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "anthropic/claude-haiku-5.5",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "cache me",
                            cache_control: { type: "ephemeral" },
                        },
                    ],
                },
            ],
        });
        const request = getChatRequestData(parsed as never);
        const parts = (request.messages[0] as Record<string, unknown>)
            .content as { cache_control?: unknown }[];
        expect(parts[0].cache_control).toEqual({ type: "ephemeral" });
    });

    it("leaves marker-free payloads untouched", () => {
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "openai",
            messages: [
                { role: "system", content: "be brief" },
                { role: "user", content: "hello" },
            ],
        });
        const request = getChatRequestData(parsed as never);
        expect(request.messages).toEqual([
            { role: "system", content: "be brief" },
            { role: "user", content: "hello" },
        ]);
    });

    it("rewrites a top-level automatic-caching marker", () => {
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "anthropic/claude-haiku-5.5",
            cache_control: { type: "ephemeral", ttl: "1h" },
            messages: [{ role: "user", content: "hello" }],
        });
        const request = getChatRequestData(parsed as never) as Record<
            string,
            unknown
        >;
        expect(request.cache_control).toEqual({ type: "ephemeral" });
    });

    it("keeps caller data that only shares the key name", () => {
        const parsed = CreateChatCompletionRequestSchema.parse({
            model: "anthropic/claude-haiku-5.5",
            messages: [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: "toolu_1",
                            name: "save",
                            input: { cache_control: { policy: "keep" } },
                        },
                    ],
                },
                { role: "user", content: "continue" },
            ],
        });
        const request = getChatRequestData(parsed as never);
        const parts = (request.messages[0] as Record<string, unknown>)
            .content as { input?: unknown }[];
        expect(parts[0].input).toEqual({ cache_control: { policy: "keep" } });
    });
});
