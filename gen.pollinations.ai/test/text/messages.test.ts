import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateMessageRequestSchema } from "@/text/messages/schema.ts";
import { chatToMessagesStream } from "@/text/messages/stream.ts";
import {
    chatToMessagesResponse,
    messagesToChatRequest,
    toolUseInput,
} from "@/text/messages/translate.ts";
import { chatToResponsesRequest } from "@/text/responses/chatRequest.ts";
import { responsesToChatCompletion } from "@/text/responses/chatResponse.ts";
import { limitInputImages } from "@/text/responses/request.ts";
import type { ChatMessage } from "@/text/types.ts";
import worker from "../../src/index.ts";
import { createMessagesRoutes } from "../../src/routes/messages.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

afterEach(() => vi.restoreAllMocks());

const model = "openai/gpt-5.4-nano";
const encoder = new TextEncoder();

const usage = {
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
};

function sse(chunks: (object | string)[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) {
                const data =
                    typeof chunk === "string" ? chunk : JSON.stringify(chunk);
                controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            }
            controller.close();
        },
    });
}

type AnthropicEvent = { type: string; [key: string]: unknown };

function parseEvents(text: string): AnthropicEvent[] {
    return text
        .split("\n\n")
        .filter((frame) => frame.trim())
        .map((frame) => {
            const [eventLine, dataLine] = frame.split("\n");
            const event = JSON.parse(dataLine.slice("data: ".length));
            expect(eventLine).toBe(`event: ${event.type}`);
            return event;
        });
}

async function translateStream(chunks: (object | string)[]) {
    const text = await new Response(
        chatToMessagesStream(sse(chunks), model),
    ).text();
    return parseEvents(text);
}

function request(body: Record<string, unknown>) {
    return CreateMessageRequestSchema.parse({
        model,
        max_tokens: 1024,
        ...body,
    });
}

describe("Messages request translation", () => {
    it("keeps system blocks, mid-conversation system entries and cache_control", () => {
        const chat = messagesToChatRequest(
            request({
                system: [
                    {
                        type: "text",
                        text: "You are terse.",
                        cache_control: { type: "ephemeral", ttl: "1h" },
                    },
                ],
                messages: [
                    { role: "user", content: "hi" },
                    {
                        role: "system",
                        content: [{ type: "text", text: "Reminder" }],
                    },
                ],
                metadata: { user_id: "session-user" },
                context_management: { edits: [] },
            }),
        );
        expect(chat).toEqual({
            model,
            max_tokens: 1024,
            stream: false,
            messages: [
                {
                    role: "system",
                    content: [
                        {
                            type: "text",
                            text: "You are terse.",
                            cache_control: { type: "ephemeral" },
                        },
                    ],
                },
                { role: "user", content: "hi" },
                {
                    role: "system",
                    content: [{ type: "text", text: "Reminder" }],
                },
            ],
        });
    });

    it("applies top-level cache_control to the last cacheable block without ttl", () => {
        const chat = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral", ttl: "1h" },
                system: "You are terse.",
                messages: [{ role: "user", content: "hi" }],
            }),
        );
        expect(chat).not.toHaveProperty("cache_control");
        expect(chat.messages).toEqual([
            { role: "system", content: "You are terse." },
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "hi",
                        cache_control: { type: "ephemeral" },
                    },
                ],
            },
        ]);
    });

    it("applies top-level cache_control to a trailing tool_result or media block", () => {
        const toolTurn = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral" },
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "toolu_1",
                                content: "file body",
                            },
                        ],
                    },
                ],
            }),
        );
        expect(toolTurn.messages).toEqual([
            {
                role: "tool",
                tool_call_id: "toolu_1",
                content: "file body",
                cache_control: { type: "ephemeral" },
            },
        ]);

        const imageTurn = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral" },
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "Inspect this." },
                            {
                                type: "image",
                                source: {
                                    type: "base64",
                                    media_type: "image/png",
                                    data: "AAAA",
                                },
                            },
                        ],
                    },
                ],
            }),
        );
        expect(imageTurn.messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "Inspect this." },
                    {
                        type: "image_url",
                        image_url: { url: "data:image/png;base64,AAAA" },
                        cache_control: { type: "ephemeral" },
                    },
                ],
            },
        ]);
    });

    it("keeps top-level cache_control on a trailing tool_result through the Responses adapter", () => {
        const chat = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral", ttl: "1h" },
                messages: [
                    { role: "user", content: "Read a.ts" },
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "tool_use",
                                id: "toolu_1",
                                name: "Read",
                                input: { path: "a.ts" },
                            },
                        ],
                    },
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "toolu_1",
                                content: "file body",
                            },
                        ],
                    },
                ],
            }),
        );
        const responses = chatToResponsesRequest(
            chat.messages as ChatMessage[],
            { model: "openai/gpt-6-luna" },
        );
        expect(responses.prompt_cache_options).toBeUndefined();
        expect(responses.input).toEqual([
            {
                role: "user",
                content: [{ type: "input_text", text: "Read a.ts" }],
            },
            {
                type: "function_call",
                call_id: "toolu_1",
                name: "Read",
                arguments: '{"path":"a.ts"}',
            },
            {
                type: "function_call_output",
                call_id: "toolu_1",
                output: [
                    {
                        type: "input_text",
                        text: "file body",
                        prompt_cache_breakpoint: { mode: "explicit" },
                    },
                ],
            },
        ]);
    });

    it("skips non-cacheable trailing blocks and falls back to earlier content", () => {
        const afterThinking = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral" },
                messages: [
                    { role: "user", content: "Plan this." },
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "thinking",
                                thinking: "signed",
                                signature: "sig",
                            },
                            {
                                type: "redacted_thinking",
                                data: "opaque",
                            },
                            {
                                type: "tool_use",
                                id: "toolu_1",
                                name: "Read",
                                input: {},
                            },
                        ],
                    },
                ],
            }),
        );
        expect(afterThinking.messages[0]).toEqual({
            role: "user",
            content: [
                {
                    type: "text",
                    text: "Plan this.",
                    cache_control: { type: "ephemeral" },
                },
            ],
        });
        expect(afterThinking.messages[1]).not.toHaveProperty("cache_control");

        const fallbackToSystem = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral" },
                system: "Static prompt",
                messages: [{ role: "user", content: "   " }],
            }),
        );
        expect(fallbackToSystem.messages).toEqual([
            {
                role: "system",
                content: [
                    {
                        type: "text",
                        text: "Static prompt",
                        cache_control: { type: "ephemeral" },
                    },
                ],
            },
            { role: "user", content: "   " },
        ]);

        const noCacheableContent = messagesToChatRequest(
            request({
                cache_control: { type: "ephemeral" },
                messages: [{ role: "user", content: "" }],
            }),
        );
        expect(noCacheableContent.messages).toEqual([
            { role: "user", content: "" },
        ]);
    });

    it("respects the 4-breakpoint cap and does not duplicate an existing trailing marker", () => {
        const marker = { type: "ephemeral" as const };
        const alreadyMarked = messagesToChatRequest(
            request({
                cache_control: marker,
                system: "Prefix",
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: "hi",
                                cache_control: marker,
                            },
                        ],
                    },
                ],
            }),
        );
        expect(alreadyMarked.messages).toEqual([
            { role: "system", content: "Prefix" },
            {
                role: "user",
                content: [{ type: "text", text: "hi", cache_control: marker }],
            },
        ]);

        const belowLimit = messagesToChatRequest(
            request({
                cache_control: marker,
                system: [
                    { type: "text", text: "s1", cache_control: marker },
                    { type: "text", text: "s2", cache_control: marker },
                ],
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "u1", cache_control: marker },
                        ],
                    },
                    { role: "assistant", content: "a1" },
                ],
            }),
        );
        expect(belowLimit.messages.at(-1)).toEqual({
            role: "assistant",
            content: [{ type: "text", text: "a1", cache_control: marker }],
        });

        const atLimit = messagesToChatRequest(
            request({
                cache_control: marker,
                system: [
                    { type: "text", text: "s1", cache_control: marker },
                    { type: "text", text: "s2", cache_control: marker },
                ],
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "u1", cache_control: marker },
                        ],
                    },
                    {
                        role: "assistant",
                        content: [
                            { type: "text", text: "a1", cache_control: marker },
                        ],
                    },
                    { role: "user", content: "u2" },
                ],
            }),
        );
        expect(atLimit.messages.at(-1)).toEqual({
            role: "user",
            content: "u2",
        });

        const nullCacheControl = messagesToChatRequest(
            request({
                cache_control: null,
                messages: [{ role: "user", content: "hi" }],
            }),
        );
        expect(nullCacheControl.messages).toEqual([
            { role: "user", content: "hi" },
        ]);
    });

    it("forwards stop sequences to the chat request", () => {
        const chat = messagesToChatRequest(
            request({
                stop_sequences: ["STOP"],
                messages: [{ role: "user", content: "hi" }],
            }),
        );
        expect(chat.stop).toEqual(["STOP"]);
    });

    it("turns tool use into tool calls and tool results into tool messages", () => {
        const chat = messagesToChatRequest(
            request({
                messages: [
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "thinking",
                                thinking: "signed",
                                signature: "sig",
                            },
                            { type: "thinking", thinking: "unsigned" },
                            { type: "text", text: "Reading." },
                            {
                                type: "tool_use",
                                id: "toolu_1",
                                name: "Read",
                                input: { path: "a.ts" },
                            },
                        ],
                    },
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "toolu_1",
                                content: [
                                    { type: "text", text: "file body" },
                                    {
                                        type: "image",
                                        source: {
                                            type: "url",
                                            url: "https://example.test/shot.png",
                                        },
                                    },
                                ],
                                cache_control: { type: "ephemeral" },
                            },
                            { type: "text", text: "Now edit it." },
                            {
                                type: "image",
                                source: {
                                    type: "base64",
                                    media_type: "image/png",
                                    data: "AAAA",
                                },
                            },
                        ],
                    },
                ],
                tools: [
                    {
                        name: "Read",
                        description: "Read a file",
                        input_schema: {
                            type: "object",
                            properties: { path: { type: "string" } },
                        },
                    },
                ],
                tool_choice: { type: "any", disable_parallel_tool_use: true },
                stop_sequences: ["END"],
            }),
        );
        expect(chat.messages).toEqual([
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "signed", signature: "sig" },
                    { type: "text", text: "Reading." },
                ],
                tool_calls: [
                    {
                        id: "toolu_1",
                        type: "function",
                        function: {
                            name: "Read",
                            arguments: '{"path":"a.ts"}',
                        },
                    },
                ],
            },
            {
                role: "tool",
                tool_call_id: "toolu_1",
                content: [{ type: "text", text: "file body" }],
                cache_control: { type: "ephemeral" },
            },
            {
                // Tool messages carry text only; the result's image leads.
                role: "user",
                content: [
                    {
                        type: "image_url",
                        image_url: { url: "https://example.test/shot.png" },
                    },
                    { type: "text", text: "Now edit it." },
                    {
                        type: "image_url",
                        image_url: { url: "data:image/png;base64,AAAA" },
                    },
                ],
            },
        ]);
        expect(chat).toMatchObject({
            tools: [
                {
                    type: "function",
                    function: {
                        name: "Read",
                        description: "Read a file",
                        parameters: { type: "object" },
                    },
                },
            ],
            tool_choice: "required",
            parallel_tool_calls: false,
            stop: ["END"],
        });
    });

    it("accepts tool search results and mid-conversation tool changes", () => {
        const tool = (name: string, extra = {}) => ({
            name,
            input_schema: { type: "object" },
            ...extra,
        });
        const chat = messagesToChatRequest(
            request({
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "toolu_1",
                                content: [
                                    {
                                        type: "tool_reference",
                                        tool_name: "TaskStop",
                                    },
                                ],
                            },
                        ],
                    },
                    {
                        // Claude Code 2.1.306 after /compact
                        role: "system",
                        content: [
                            { type: "text", text: "Tools changed." },
                            {
                                type: "tool_addition",
                                tool: {
                                    type: "tool_definition",
                                    definition: tool("Artifact"),
                                },
                            },
                            {
                                type: "tool_addition",
                                tool: {
                                    type: "tool_definition",
                                    definition: tool("Read", {
                                        description: "Read v2",
                                    }),
                                },
                            },
                        ],
                    },
                    {
                        role: "system",
                        content: [
                            {
                                type: "tool_removal",
                                tool: { type: "tool_reference", name: "Read" },
                            },
                        ],
                    },
                ],
                tools: [
                    tool("Read", { description: "Read v1" }),
                    tool("TaskStop", { defer_loading: true }),
                ],
            }),
        );
        expect(chat.messages).toEqual([
            {
                role: "tool",
                tool_call_id: "toolu_1",
                content: [{ type: "text", text: "Tool loaded: TaskStop" }],
            },
            {
                role: "system",
                content: [{ type: "text", text: "Tools changed." }],
            },
        ]);
        expect(chat.tools).toEqual(
            [
                ["Read", "Read v2"],
                ["TaskStop", undefined],
                ["Artifact", undefined],
            ].map(([name, description]) => ({
                type: "function",
                function: {
                    name,
                    ...(description && { description }),
                    parameters: { type: "object" },
                },
            })),
        );
    });

    it("sends documents as Chat file and text parts, also from tool results", () => {
        const pdf = {
            type: "document",
            source: {
                type: "base64",
                media_type: "application/pdf",
                data: "JVBERi0=",
            },
        };
        const chat = messagesToChatRequest(
            request({
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                // Claude Code's Read tool returns a PDF this way.
                                type: "tool_result",
                                tool_use_id: "toolu_1",
                                content: [
                                    {
                                        type: "text",
                                        text: "PDF file read: a.pdf",
                                    },
                                    pdf,
                                    {
                                        type: "document",
                                        source: {
                                            type: "text",
                                            media_type: "text/plain",
                                            data: "notes",
                                        },
                                    },
                                ],
                            },
                            {
                                ...pdf,
                                title: "b.pdf",
                                cache_control: { type: "ephemeral" },
                            },
                            { type: "text", text: "Compare them." },
                        ],
                    },
                ],
            }),
        );
        const filePart = {
            type: "file",
            file: { file_data: "data:application/pdf;base64,JVBERi0=" },
        };
        expect(chat.messages).toEqual([
            {
                role: "tool",
                tool_call_id: "toolu_1",
                content: [
                    { type: "text", text: "PDF file read: a.pdf" },
                    { type: "text", text: "notes" },
                ],
            },
            {
                // Tool messages carry text only; the result's PDF leads.
                role: "user",
                content: [
                    filePart,
                    { ...filePart, cache_control: { type: "ephemeral" } },
                    { type: "text", text: "Compare them." },
                ],
            },
        ]);
    });

    it.each([
        { type: "url", url: "https://example.test/a.pdf" },
        { type: "content", content: "inline" },
        { type: "file", file_id: "file_1" },
    ])("rejects a document with a $type source by name", (source) => {
        expect(() =>
            messagesToChatRequest(
                request({
                    messages: [
                        {
                            role: "user",
                            content: [{ type: "document", source }],
                        },
                    ],
                }),
            ),
        ).toThrow(`A document with a ${source.type} source is not supported`);
    });

    it.each([
        [{ type: "disabled" }, undefined, "none"],
        [{ type: "enabled", budget_tokens: 1024 }, undefined, "low"],
        [{ type: "enabled", budget_tokens: 10_000 }, undefined, "xhigh"],
        [{ type: "adaptive", display: "omitted" }, { effort: "high" }, "high"],
        [{ type: "adaptive" }, undefined, undefined],
        [undefined, { effort: "low" }, "low"],
        [undefined, { effort: "max" }, "max"],
        [undefined, { effort: "future-level" }, undefined],
        [undefined, undefined, undefined],
        [{ type: "disabled" }, { effort: "high" }, "none"],
    ])(
        "maps thinking %j with output_config %j to reasoning_effort %s",
        (thinking, outputConfig, effort) => {
            const chat = messagesToChatRequest(
                request({
                    messages: [{ role: "user", content: "hi" }],
                    thinking,
                    ...(outputConfig && { output_config: outputConfig }),
                }),
            );
            expect(chat.reasoning_effort).toBe(effort);
        },
    );

    it("raises Claude Code's 1-token model check to the 16 every provider accepts", () => {
        expect(
            messagesToChatRequest(
                request({
                    max_tokens: 1,
                    messages: [{ role: "user", content: "Hi" }],
                }),
            ).max_tokens,
        ).toBe(16);
    });

    it("rejects server tools with the tag Claude Code recognizes", () => {
        expect(() =>
            messagesToChatRequest(
                request({
                    messages: [{ role: "user", content: "hi" }],
                    tools: [
                        { type: "web_search_20250305", name: "web_search" },
                    ],
                }),
            ),
        ).toThrow("Input tag 'web_search_20250305'");
    });
});

describe("Messages response translation", () => {
    it("returns thinking, text and tool use with Anthropic usage", () => {
        const message = chatToMessagesResponse(
            {
                id: "chatcmpl_1",
                object: "chat.completion",
                created: 1,
                choices: [
                    {
                        finish_reason: "tool_calls",
                        message: {
                            role: "assistant",
                            content: "Editing.",
                            reasoning_content: "Plan the edit.",
                            tool_calls: [
                                {
                                    id: "call_1",
                                    type: "function",
                                    function: {
                                        name: "Edit",
                                        arguments: '{"path":"a.ts"}',
                                    },
                                },
                            ],
                        },
                    },
                ],
                usage,
            },
            model,
        );
        expect(message).toEqual({
            id: "chatcmpl_1",
            type: "message",
            role: "assistant",
            model,
            content: [
                { type: "thinking", thinking: "Plan the edit.", signature: "" },
                { type: "text", text: "Editing." },
                {
                    type: "tool_use",
                    id: "call_1",
                    name: "Edit",
                    input: { path: "a.ts" },
                },
            ],
            stop_reason: "tool_use",
            stop_sequence: null,
            usage: {
                input_tokens: 15,
                output_tokens: 30,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 5,
            },
        });
    });

    it("prefers signed provider thinking blocks and maps max_tokens", () => {
        const message = chatToMessagesResponse(
            {
                id: "chatcmpl_2",
                object: "chat.completion",
                created: 1,
                choices: [
                    {
                        finish_reason: "length",
                        message: {
                            role: "assistant",
                            content: "Partial",
                            reasoning_content: "duplicate",
                            content_blocks: [
                                {
                                    type: "thinking",
                                    thinking: "signed",
                                    signature: "sig",
                                },
                                { type: "text", text: "Partial" },
                            ],
                        },
                    },
                ],
                usage,
            },
            model,
        );
        expect(message.content).toEqual([
            { type: "thinking", thinking: "signed", signature: "sig" },
            { type: "text", text: "Partial" },
        ]);
        expect(message.stop_reason).toBe("max_tokens");
    });

    it("round-trips a Gemini tool-call signature in an empty thinking block", () => {
        const call = (id: string, thought_signature?: string) => ({
            id,
            type: "function" as const,
            function: { name: "Read", arguments: "{}", thought_signature },
        });
        const message = chatToMessagesResponse(
            {
                id: "chatcmpl_3",
                object: "chat.completion",
                created: 1,
                choices: [
                    {
                        finish_reason: "tool_calls",
                        message: {
                            role: "assistant",
                            content: null,
                            tool_calls: [
                                call("call_a", "AY8/+="),
                                call("call_b"),
                            ],
                        },
                    },
                ],
                usage,
            },
            model,
        );
        expect(message.content).toEqual([
            { type: "thinking", thinking: "", signature: "gemini:AY8/+=" },
            { type: "tool_use", id: "call_a", name: "Read", input: {} },
            { type: "tool_use", id: "call_b", name: "Read", input: {} },
        ]);
        // Clients replay the thinking block; Gemini wants the signature back
        // on the first call and rejects the call without it.
        const chat = messagesToChatRequest(
            request({
                messages: [
                    { role: "user", content: "Read both." },
                    { role: "assistant", content: message.content },
                ],
            }),
        );
        expect(chat.messages[1]).toEqual({
            role: "assistant",
            content: null,
            tool_calls: [call("call_a", "AY8/+="), call("call_b")],
        });
    });

    it("drops a tool call the token limit cut off instead of failing", () => {
        const message = chatToMessagesResponse(
            {
                id: "chatcmpl_4",
                object: "chat.completion",
                created: 1,
                choices: [
                    {
                        finish_reason: "length",
                        message: {
                            role: "assistant",
                            content: "Writing.",
                            tool_calls: [
                                {
                                    id: "call_cut",
                                    type: "function",
                                    function: {
                                        name: "Write",
                                        // Cut off by max_tokens: no closing brace.
                                        arguments: '{"path":"poem.txt","con',
                                    },
                                },
                            ],
                        },
                    },
                ],
                usage,
            },
            model,
        );
        expect(message.content).toEqual([{ type: "text", text: "Writing." }]);
        expect(message.stop_reason).toBe("max_tokens");
    });

    it("still rejects unparseable tool arguments that were not cut off", () => {
        expect(() =>
            chatToMessagesResponse(
                {
                    id: "chatcmpl_5",
                    object: "chat.completion",
                    created: 1,
                    choices: [
                        {
                            finish_reason: "tool_calls",
                            message: {
                                role: "assistant",
                                content: null,
                                tool_calls: [
                                    {
                                        id: "call_bad",
                                        type: "function",
                                        function: {
                                            name: "Write",
                                            arguments: '{"broken":',
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                    usage,
                },
                model,
            ),
        ).toThrow();
    });
});

describe("Messages stream translation", () => {
    it("rejects malformed tool arguments instead of silently replacing them", async () => {
        expect(() => toolUseInput('{"broken":')).toThrow();
        const events = await translateStream([
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    id: "t",
                                    function: {
                                        name: "Write",
                                        arguments: '{"broken":',
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            { choices: [], usage },
            "[DONE]",
        ]);
        expect(events.some((event) => event.type === "error")).toBe(true);
        expect(events.some((event) => event.type === "message_stop")).toBe(
            false,
        );
    });

    it("drops a tool call the token limit cut off and stops with max_tokens", async () => {
        const events = await translateStream([
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    id: "t",
                                    function: {
                                        name: "Write",
                                        arguments: '{"path":"poem.txt","con',
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            { choices: [{ delta: {}, finish_reason: "length" }], usage },
            "[DONE]",
        ]);
        expect(events.some((event) => event.type === "error")).toBe(false);
        expect(events.some((event) => event.type === "message_stop")).toBe(
            true,
        );
        expect(
            events.some(
                (event) =>
                    event.type === "content_block_start" &&
                    (event.content_block as { type: string }).type ===
                        "tool_use",
            ),
        ).toBe(false);
        const delta = events.find((event) => event.type === "message_delta");
        expect(delta).toMatchObject({ delta: { stop_reason: "max_tokens" } });
    });

    it("streams thinking and text blocks, then tool use and usage", async () => {
        const events = await translateStream([
            { choices: [{ delta: { reasoning_content: "Think" } }] },
            {
                choices: [
                    {
                        delta: {
                            content_blocks: [{ delta: { signature: "sig" } }],
                        },
                    },
                ],
            },
            { choices: [{ delta: { content: "Hel" } }] },
            { choices: [{ delta: { content: "lo" } }] },
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    id: "call_1",
                                    function: {
                                        name: "Bash",
                                        arguments: '{"co',
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    function: { arguments: 'mmand":"ls"}' },
                                },
                            ],
                        },
                        finish_reason: "tool_calls",
                    },
                ],
            },
            { choices: [], usage },
            "[DONE]",
        ]);
        expect(events.map((event) => event.type)).toEqual([
            "message_start",
            "content_block_start",
            "content_block_delta",
            "content_block_delta",
            "content_block_stop",
            "content_block_start",
            "content_block_delta",
            "content_block_delta",
            "content_block_stop",
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
            "message_delta",
            "message_stop",
        ]);
        expect(events[1]).toMatchObject({
            index: 0,
            content_block: { type: "thinking" },
        });
        expect(events[3]).toMatchObject({
            delta: { type: "signature_delta", signature: "sig" },
        });
        expect(events[7]).toMatchObject({
            index: 1,
            delta: { type: "text_delta", text: "lo" },
        });
        expect(events[9]).toMatchObject({
            index: 2,
            content_block: { type: "tool_use", id: "call_1", name: "Bash" },
        });
        expect(events[10]).toMatchObject({
            delta: {
                type: "input_json_delta",
                partial_json: '{"command":"ls"}',
            },
        });
        expect(events[12]).toMatchObject({
            delta: { stop_reason: "tool_use" },
            usage: {
                input_tokens: 15,
                output_tokens: 30,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 5,
            },
        });
    });

    const call = (index: number, fields: object) => ({
        choices: [{ delta: { tool_calls: [{ index, ...fields }] } }],
    });

    it("emits interleaved parallel tool calls as separate blocks", async () => {
        const events = await translateStream([
            call(0, {
                id: "call_a",
                function: { name: "Read", arguments: "" },
            }),
            call(1, {
                id: "call_b",
                function: { name: "Grep", arguments: "" },
            }),
            call(1, { function: { arguments: '{"pattern":' } }),
            call(0, { function: { arguments: '{"path":"a.ts"}' } }),
            call(1, { function: { arguments: '"TODO"}' } }),
            { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage },
            "[DONE]",
        ]);
        const blocks = events.filter(
            (event) => event.type === "content_block_start",
        );
        const inputs = events.filter(
            (event) => event.type === "content_block_delta",
        );
        expect(blocks.map((event) => event.content_block)).toMatchObject([
            { type: "tool_use", id: "call_a", name: "Read" },
            { type: "tool_use", id: "call_b", name: "Grep" },
        ]);
        expect(inputs.map((event) => event.delta)).toEqual([
            { type: "input_json_delta", partial_json: '{"path":"a.ts"}' },
            { type: "input_json_delta", partial_json: '{"pattern":"TODO"}' },
        ]);
        expect(events.at(-2)).toMatchObject({
            delta: { stop_reason: "tool_use" },
        });
    });

    function toolBlock(index: number, id: string, name: string, input: string) {
        return [
            {
                type: "content_block_start",
                index,
                content_block: { type: "tool_use", id, name },
            },
            {
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: input },
            },
            { type: "content_block_stop", index },
        ];
    }

    it.each([
        ["whole", ['{"path":"b.txt"}']],
        ["fragmented", ['{"path":', '"b.txt"}']],
    ] as const)(
        "keeps distinct calls at index 0 with %s arguments",
        async (_, parts) => {
            const events = await translateStream([
                call(0, {
                    id: "call_a",
                    function: {
                        name: "save_file",
                        arguments: '{"path":"a.txt"}',
                        thought_signature: "AY8/+=",
                    },
                }),
                call(0, {
                    id: "call_b",
                    function: { name: "save_file", arguments: parts[0] },
                }),
                ...parts
                    .slice(1)
                    .map((args) => call(0, { function: { arguments: args } })),
                { choices: [{ delta: {}, finish_reason: "stop" }], usage },
                "[DONE]",
            ]);
            expect(events.slice(1, -2)).toMatchObject([
                { index: 0, content_block: { type: "thinking" } },
                {
                    index: 0,
                    delta: {
                        type: "signature_delta",
                        signature: "gemini:AY8/+=",
                    },
                },
                { index: 0, type: "content_block_stop" },
                ...toolBlock(1, "call_a", "save_file", '{"path":"a.txt"}'),
                ...toolBlock(2, "call_b", "save_file", '{"path":"b.txt"}'),
            ]);
            expect(events.at(-2)).toMatchObject({
                delta: { stop_reason: "tool_use" },
            });
            expect(events.at(-1)?.type).toBe("message_stop");
        },
    );

    it.each([
        ["late", "call_a", "call_a"],
        ["absent", undefined, "toolu_0"],
    ] as const)(
        "keeps argument fragments together when the ID is %s",
        async (_, id, expectedId) => {
            const events = await translateStream([
                call(0, { function: { name: "Read", arguments: '{"x":' } }),
                call(0, { id, function: { arguments: "1}" } }),
                {
                    choices: [{ delta: {}, finish_reason: "tool_calls" }],
                    usage,
                },
                "[DONE]",
            ]);
            expect(events.slice(1, -2)).toMatchObject(
                toolBlock(0, expectedId, "Read", '{"x":1}'),
            );
            expect(events.at(-1)?.type).toBe("message_stop");
        },
    );

    it("streams a Gemini tool-call signature in a thinking block", async () => {
        const events = await translateStream([
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    id: "call_a",
                                    function: { name: "Read", arguments: "{}" },
                                },
                            ],
                        },
                    },
                ],
            },
            // The signature may arrive in a later chunk than the call.
            {
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                {
                                    index: 0,
                                    function: { thought_signature: "AY8/+=" },
                                },
                            ],
                        },
                    },
                ],
            },
            { choices: [{ delta: {}, finish_reason: "stop" }], usage },
            "[DONE]",
        ]);
        expect(events.slice(1, -2)).toEqual([
            {
                type: "content_block_start",
                index: 0,
                content_block: {
                    type: "thinking",
                    thinking: "",
                    signature: "",
                },
            },
            {
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature: "gemini:AY8/+=" },
            },
            { type: "content_block_stop", index: 0 },
            {
                type: "content_block_start",
                index: 1,
                content_block: {
                    type: "tool_use",
                    id: "call_a",
                    name: "Read",
                    input: {},
                },
            },
            {
                type: "content_block_delta",
                index: 1,
                delta: { type: "input_json_delta", partial_json: "{}" },
            },
            { type: "content_block_stop", index: 1 },
        ]);
    });

    it.each([
        {
            name: "usage is missing",
            chunks: [{ choices: [{ delta: { content: "hi" } }] }, "[DONE]"],
        },
        {
            name: "the provider sends an error",
            chunks: [
                { choices: [{ delta: { content: "hi" } }] },
                { error: { message: "usage_missing" } },
            ],
        },
        {
            name: "the stream ends early",
            chunks: [{ choices: [{ delta: { content: "hi" } }] }],
        },
    ])("ends with an error event when $name", async ({ chunks }) => {
        const events = await translateStream(chunks);
        expect(events.at(-1)).toMatchObject({
            type: "error",
            error: { type: "api_error" },
        });
        expect(events.map((event) => event.type)).not.toContain("message_stop");
    });

    it("sends pings while the provider is silent", async () => {
        let release: () => void = () => {};
        const body = new ReadableStream<Uint8Array>({
            async start(controller) {
                await new Promise<void>((resolve) => {
                    release = resolve;
                });
                controller.enqueue(
                    encoder.encode(
                        `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`,
                    ),
                );
                controller.close();
            },
        });
        const reader = chatToMessagesStream(body, model, 30).getReader();
        const decoder = new TextDecoder();
        expect(decoder.decode((await reader.read()).value)).toContain(
            "event: message_start",
        );
        expect(decoder.decode((await reader.read()).value)).toContain(
            "event: ping",
        );
        release();
        let rest = "";
        for (
            let chunk = await reader.read();
            !chunk.done;
            chunk = await reader.read()
        ) {
            rest += decoder.decode(chunk.value);
        }
        expect(rest).toContain("event: message_stop");
    });
});

describe("POST /v1/messages", () => {
    beforeEach(async () => {
        await env.KV.put(
            "model-stats-v3",
            JSON.stringify({
                value: { data: [{ model, avg_cost_usd: 0.001 }] },
                ttl: 3600,
            }),
        );
    });

    /** Mock the provider and Tinybird; returns what each received. */
    function mockUpstream(
        options: {
            withUsage?: boolean;
            withThinking?: boolean;
            failCompletion?: boolean;
            failModel?: string;
        } = {},
    ): {
        events: TinybirdEvent[];
        providerBodies: Record<string, unknown>[];
    } {
        const events: TinybirdEvent[] = [];
        const providerBodies: Record<string, unknown>[] = [];
        const providerUsage = options.withUsage === false ? {} : { usage };
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const upstream = new Request(input, init);
                if (new URL(upstream.url).pathname === "/v0/events") {
                    events.push(
                        ...(await upstream.text())
                            .trim()
                            .split("\n")
                            .map((line) => JSON.parse(line)),
                    );
                    return Response.json({});
                }
                const body = (await upstream.json().catch(() => null)) as {
                    model?: string;
                    messages?: unknown;
                    input?: unknown;
                    stream?: boolean;
                } | null;
                if (body?.input) {
                    providerBodies.push(body);
                    const result = {
                        id: "resp_test",
                        object: "response",
                        model,
                        status: "completed",
                        output: [],
                        ...(options.withUsage !== false && {
                            usage: {
                                input_tokens: 120,
                                output_tokens: 30,
                                total_tokens: 150,
                            },
                        }),
                    };
                    if (!body.stream) return Response.json(result);
                    return new Response(
                        sse([{ type: "response.completed", response: result }]),
                        { headers: { "content-type": "text/event-stream" } },
                    );
                }
                if (!body?.messages) return Response.json({ data: [] });
                providerBodies.push(body);
                if (options.failModel && body.model === options.failModel)
                    return new Response("unavailable", { status: 503 });
                const finishReason = options.failCompletion ? "error" : "stop";
                if (body.stream) {
                    return new Response(
                        sse([
                            { choices: [{ delta: { content: "Hello" } }] },
                            {
                                choices: [
                                    { delta: {}, finish_reason: finishReason },
                                ],
                            },
                            { choices: [], ...providerUsage },
                            "[DONE]",
                        ]),
                        { headers: { "content-type": "text/event-stream" } },
                    );
                }
                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    created: 1,
                    model,
                    ...(options.failCompletion && {
                        payg_credits_charged: 1,
                    }),
                    choices: [
                        {
                            index: 0,
                            finish_reason: finishReason,
                            message: {
                                role: "assistant",
                                content: "Hello",
                                ...(options.withThinking && {
                                    content_blocks: [
                                        {
                                            type: "thinking",
                                            thinking: "A plan",
                                            signature: "provider-signature",
                                        },
                                    ],
                                }),
                            },
                        },
                    ],
                    ...providerUsage,
                });
            },
        );
        return { events, providerBodies };
    }

    async function call(
        path: "/v1/messages" | "/v1/chat/completions" | "/v1/responses",
        body: Record<string, unknown> | string,
        key?: string,
    ) {
        const bindings = {
            ...withInlineGenerationCoordinator(env),
            TINYBIRD_INGEST_URL:
                "https://tinybird.test/v0/events?name=generation_event_v2",
        };
        const ctx = createExecutionContext();
        const serialized =
            typeof body === "string" ? body : JSON.stringify(body);
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}?beta=true`, {
                method: "POST",
                headers: {
                    ...(key && { Authorization: `Bearer ${key}` }),
                    "Content-Type": "application/json",
                    "Content-Length": String(encoder.encode(serialized).length),
                    "anthropic-version": "2023-06-01",
                    "anthropic-beta": "interleaved-thinking-2025-05-14",
                },
                body: serialized,
            }),
            bindings,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        return { response, text };
    }

    const hy41 = "accounts/fireworks/models/hy4p1-flash";
    const hy4 = "accounts/fireworks/models/hy4-flash";
    it.each([
        ["alone", "tencent/hy4.1-flash", undefined, [[hy41, "high"]]],
        [
            // Hy4 takes paid balance only, so this caller's list skips it.
            "after a skipped model",
            "tencent/hy4,tencent/hy4.1-flash",
            undefined,
            [[hy41, "high"]],
        ],
        [
            "after a failed model",
            "tencent/hy4-flash,tencent/hy4.1-flash",
            hy4,
            [
                [hy4, undefined],
                [hy41, "high"],
            ],
        ],
        [
            "before another model",
            "tencent/hy4.1-flash,tencent/hy4-flash",
            hy41,
            [
                [hy41, "high"],
                [hy4, undefined],
            ],
        ],
    ])(
        "turns adaptive thinking on for Hy4.1 Flash only: %s",
        async (_label, models, failModel, expected) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { providerBodies } = mockUpstream({ failModel });
            const { response, text } = await call(
                "/v1/messages",
                {
                    model: models,
                    max_tokens: 256,
                    messages: [{ role: "user", content: `adaptive ${models}` }],
                    thinking: { type: "adaptive" },
                },
                caller.key,
            );
            expect(response.status, text).toBe(200);
            expect(
                providerBodies.map((body) => [
                    body.model,
                    body.reasoning_effort,
                ]),
            ).toEqual(expected);
            for (const body of providerBodies) {
                expect(body).not.toHaveProperty("thinking");
                expect(body).not.toHaveProperty("adaptiveThinking");
            }
        },
    );

    it.each([false, true])(
        "sends effort without thinking to the provider with stream=%s",
        async (stream) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { providerBodies } = mockUpstream();
            const { response, text } = await call(
                "/v1/messages",
                {
                    model,
                    stream,
                    max_tokens: 256,
                    messages: [{ role: "user", content: `effort ${stream}` }],
                    output_config: { effort: "high" },
                },
                caller.key,
            );
            expect(response.status, text).toBe(200);
            expect(providerBodies).toHaveLength(1);
            expect(providerBodies[0].reasoning_effort).toBe("high");
        },
    );

    it.each([false, true])(
        "bills like Chat Completions with stream=%s",
        async (stream) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { events, providerBodies } = mockUpstream();
            const db = drizzle(env.DB);

            const chat = await call(
                "/v1/chat/completions",
                {
                    model,
                    stream,
                    messages: [{ role: "user", content: `chat ${stream}` }],
                },
                caller.key,
            );
            expect(chat.response.status, chat.text).toBe(200);
            const afterChat = await getUserBalance(db, caller.userId);

            const messages = await call(
                "/v1/messages",
                {
                    model,
                    stream,
                    max_tokens: 256,
                    messages: [{ role: "user", content: `messages ${stream}` }],
                    thinking: { type: "adaptive" },
                    metadata: { user_id: "claude-code-user" },
                },
                caller.key,
            );
            expect(messages.response.status, messages.text).toBe(200);
            const afterMessages = await getUserBalance(db, caller.userId);

            const expectedUsage = {
                input_tokens: 15,
                output_tokens: 30,
                cache_read_input_tokens: 100,
                cache_creation_input_tokens: 5,
            };
            if (stream) {
                expect(messages.response.headers.get("content-type")).toContain(
                    "text/event-stream",
                );
                const parsed = parseEvents(messages.text);
                expect(parsed.at(-1)).toMatchObject({ type: "message_stop" });
                expect(parsed.at(-2)).toMatchObject({
                    delta: { stop_reason: "end_turn" },
                    usage: expectedUsage,
                });
            } else {
                expect(JSON.parse(messages.text)).toMatchObject({
                    type: "message",
                    model,
                    content: [{ type: "text", text: "Hello" }],
                    stop_reason: "end_turn",
                    usage: expectedUsage,
                });
            }
            expect(providerBodies[1].messages).toEqual([
                { role: "user", content: `messages ${stream}` },
            ]);
            expect(providerBodies[1]).not.toHaveProperty("metadata");

            // One billed event each, at the same price, charged once each.
            const billed = events.filter((event) => event.isBilledUsage);
            expect(billed).toHaveLength(2);
            expect(billed[1].totalPrice).toBeGreaterThan(0);
            expect(billed[1].totalPrice).toBe(billed[0].totalPrice);
            expect(billed[1].tokenCountPromptCached).toBe(
                billed[0].tokenCountPromptCached,
            );
            const chatCharge = 100 - afterChat.tierBalance;
            expect(
                afterChat.tierBalance - afterMessages.tierBalance,
            ).toBeCloseTo(chatCharge, 10);
        },
    );

    it.each([false, true])(
        "forwards top-level cache_control as a block marker through /v1/messages (stream=%s)",
        async (stream) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { providerBodies } = mockUpstream();
            const { response, text } = await call(
                "/v1/messages",
                {
                    model,
                    stream,
                    max_tokens: 256,
                    cache_control: { type: "ephemeral", ttl: "1h" },
                    system: "You are terse.",
                    messages: [
                        {
                            role: "user",
                            content: [
                                {
                                    type: "text",
                                    text: `auto cache ${stream}`,
                                },
                                {
                                    type: "image",
                                    source: {
                                        type: "base64",
                                        media_type: "image/png",
                                        data: "AAAA",
                                    },
                                },
                            ],
                        },
                    ],
                },
                caller.key,
            );
            expect(response.status, text).toBe(200);
            expect(providerBodies).toHaveLength(1);
            expect(providerBodies[0]).not.toHaveProperty("cache_control");
            expect(providerBodies[0].messages).toEqual([
                { role: "system", content: "You are terse." },
                {
                    role: "user",
                    content: [
                        { type: "text", text: `auto cache ${stream}` },
                        {
                            type: "image_url",
                            image_url: { url: "data:image/png;base64,AAAA" },
                            cache_control: { type: "ephemeral" },
                        },
                    ],
                },
            ]);
        },
    );

    it.each(
        (["/v1/messages", "/v1/chat/completions"] as const).flatMap((path) =>
            [false, true].map((stream) => ({ path, stream })),
        ),
    )(
        "retries failed $path completions without charging or caching, stream=$stream",
        async ({ path, stream }) => {
            const caller = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const options = { failCompletion: true };
            const { events, providerBodies } = mockUpstream(options);
            const body = {
                model: "cohere/command-a-plus",
                stream,
                max_tokens: 256,
                messages: [
                    { role: "user", content: `failed ${path} ${stream}` },
                ],
            };
            const { response, text } = await call(path, body, caller.key);
            expect(response.status).toBe(stream ? 200 : 502);
            expect(text).not.toContain("payg_credits_charged");
            if (path === "/v1/messages") {
                const error = stream
                    ? parseEvents(text).at(-1)
                    : JSON.parse(text);
                expect(error).toMatchObject({
                    type: "error",
                    error: {
                        type: "api_error",
                        message:
                            "Chat Completions provider failed to complete the response",
                    },
                });
            } else {
                expect(text).toContain(
                    stream
                        ? '"finish_reason":"error"'
                        : "Chat Completions provider failed to complete the response",
                );
            }
            const generationEvents = events.filter(
                (event) => "isBilledUsage" in event,
            );
            expect(generationEvents).not.toHaveLength(0);
            expect(
                generationEvents.every((event) => !event.isBilledUsage),
            ).toBe(true);
            expect(
                (await getUserBalance(drizzle(env.DB), caller.userId))
                    .packBalance,
            ).toBe(100);

            const failedCalls = providerBodies.length;
            options.failCompletion = false;
            const recovered = await call(path, body, caller.key);
            expect(recovered.response.status, recovered.text).toBe(200);
            expect(recovered.text).toContain("Hello");
            expect(recovered.response.headers.get("X-Cache")).toBe("MISS");
            expect(providerBodies).toHaveLength(failedCalls + 1);

            const cached = await call(path, body, caller.key);
            expect(cached.response.headers.get("X-Cache")).toBe("HIT");
            expect(providerBodies).toHaveLength(failedCalls + 1);
        },
    );

    it.each([false, true])(
        "fails without provider usage and is not billed, stream=%s",
        async (stream) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { events } = mockUpstream({ withUsage: false });
            const { response, text } = await call(
                "/v1/messages",
                {
                    model,
                    stream,
                    max_tokens: 256,
                    messages: [{ role: "user", content: `no usage ${stream}` }],
                },
                caller.key,
            );
            if (stream) {
                expect(response.status).toBe(200);
                expect(parseEvents(text).at(-1)).toMatchObject({
                    type: "error",
                    error: { type: "api_error" },
                });
            } else {
                expect(response.status).toBe(502);
                expect(JSON.parse(text)).toMatchObject({
                    type: "error",
                    error: { type: "api_error" },
                });
            }
            expect(events.filter((event) => event.isBilledUsage)).toEqual([]);
            expect(
                (await getUserBalance(drizzle(env.DB), caller.userId))
                    .tierBalance,
            ).toBe(100);
        },
    );

    it.each([
        {
            name: "empty messages",
            body: { model, messages: [] },
            auth: true,
            status: 400,
            type: "invalid_request_error",
        },
        {
            name: "missing credentials",
            body: { model },
            auth: false,
            status: 401,
            type: "authentication_error",
        },
        {
            name: "an image model",
            body: { model: "flux" },
            auth: true,
            status: 400,
            type: "invalid_request_error",
        },
        {
            name: "a list of image models",
            body: { model: "flux,zimage" },
            auth: true,
            status: 400,
            type: "invalid_request_error",
        },
        {
            name: "a missing max_tokens",
            body: { model, max_tokens: undefined },
            auth: true,
            status: 400,
            type: "invalid_request_error",
        },
    ])(
        "returns an Anthropic error for $name",
        async ({ body, auth, status, type }) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            mockUpstream();
            const { response, text } = await call(
                "/v1/messages",
                {
                    max_tokens: 256,
                    messages: [{ role: "user", content: "hi" }],
                    ...body,
                },
                auth ? caller.key : undefined,
            );
            expect(response.status, text).toBe(status);
            expect(JSON.parse(text)).toMatchObject({
                type: "error",
                error: { type },
            });
        },
    );

    // Claude Code switches off the feature that sent a block when the
    // rejection names the block's tag the way Anthropic does.
    it.each([
        {
            name: "a message",
            content: [{ type: "tool_future", tool: {} }],
            prefix: "messages.0.content.0: Input tag 'tool_future' found using 'type' does not match any of the expected tags: 'text', ",
        },
        {
            name: "a tool result",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "toolu_1",
                    content: [{ type: "search_result" }],
                },
            ],
            prefix: "messages.0.content.0.content.0: Input tag 'search_result' found using 'type' does not match any of the expected tags: 'text', ",
        },
    ])(
        "names an unknown block type in $name the way Anthropic does",
        async ({ content, prefix }) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { response, text } = await call(
                "/v1/messages",
                {
                    model,
                    max_tokens: 256,
                    messages: [{ role: "user", content }],
                },
                caller.key,
            );
            expect(response.status, text).toBe(400);
            const { message } = JSON.parse(text).error;
            expect(message.startsWith(prefix), message).toBe(true);
        },
    );

    it("rejects more than four stop sequences with the field path", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 100 },
        });
        const { response, text } = await call(
            "/v1/messages",
            {
                model,
                max_tokens: 256,
                stop_sequences: ["a", "b", "c", "d", "e"],
                messages: [{ role: "user", content: "hi" }],
            },
            caller.key,
        );
        expect(response.status, text).toBe(400);
        const { error } = JSON.parse(text);
        expect(error.type).toBe("invalid_request_error");
        expect(error.message).toContain("stop_sequences");
    });

    it.each([
        { name: "malformed JSON", body: "{", status: 400 },
        {
            name: "an oversized body",
            body: "x".repeat(32 * 1024 * 1024 + 1),
            status: 413,
        },
    ])("returns an Anthropic error for $name", async ({ body, status }) => {
        const { response, text } = await call("/v1/messages", body);
        expect(response.status).toBe(status);
        expect(JSON.parse(text)).toMatchObject({
            type: "error",
            error: {
                type:
                    status === 413
                        ? "request_too_large"
                        : "invalid_request_error",
            },
        });
    });

    it("sends a PDF document to Azure OpenAI as a Chat file part", async () => {
        const caller = await createTestApiKey({ user: { packBalance: 100 } });
        const { providerBodies } = mockUpstream();
        const { response, text } = await call(
            "/v1/messages",
            {
                model,
                max_tokens: 32,
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "document",
                                source: {
                                    type: "base64",
                                    media_type: "application/pdf",
                                    data: "JVBERi0x",
                                },
                            },
                            { type: "text", text: "What word is in this PDF?" },
                        ],
                    },
                ],
            },
            caller.key,
        );
        expect(response.status, text).toBe(200);
        expect(providerBodies[0].messages).toEqual([
            {
                role: "user",
                content: [
                    {
                        type: "file",
                        file: {
                            file_data: "data:application/pdf;base64,JVBERi0x",
                            // Azure reports a missing file_id without it.
                            filename: "document.pdf",
                        },
                    },
                    { type: "text", text: "What word is in this PDF?" },
                ],
            },
        ]);
    });

    it("replaces the oldest images over the model's limit, tool results included", async () => {
        const caller = await createTestApiKey({ user: { packBalance: 100 } });
        const { providerBodies } = mockUpstream();
        const limit = TEXT_SERVICES[model].maxReferenceImages as number;
        const image = (n: number) => ({
            type: "image",
            source: { type: "base64", media_type: "image/png", data: `${n}` },
        });
        // Claude Code opens screenshots with its Read tool, then one is pasted.
        const reads = Array.from({ length: limit + 1 }, (_, n) => [
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        id: `toolu_${n}`,
                        name: "Read",
                        input: { file_path: `shot${n}.png` },
                    },
                ],
            },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: `toolu_${n}`,
                        content: [image(n)],
                    },
                ],
            },
        ]).flat();
        const { response, text } = await call(
            "/v1/messages",
            {
                model,
                max_tokens: 32,
                messages: [
                    ...reads,
                    {
                        role: "user",
                        content: [
                            image(limit + 1),
                            { type: "text", text: "Compare them." },
                        ],
                    },
                ],
            },
            caller.key,
        );
        expect(response.status, text).toBe(200);
        // Two over the limit drops one block of the oldest; the rest stay.
        const dropped = Math.ceil(limit / 5);
        const sent = JSON.stringify(providerBodies[0].messages);
        const note = `[image omitted: over the ${limit}-image limit]`;
        expect(sent.split(note)).toHaveLength(dropped + 1);
        expect(sent.match(/data:image\/png;base64,\d+/g)).toEqual(
            Array.from(
                { length: limit + 2 - dropped },
                (_, n) => `data:image/png;base64,${n + dropped}`,
            ),
        );
    });

    it.each([
        // One old image cannot fill a block, so the new turn stays whole.
        ["keeps the newest turn whole when it fits", 1, 10, 1],
        ["trims a newest turn over the limit to the limit", 1, 12, 3],
    ])("%s", (_, old, fresh, dropped) => {
        const images = (from: number, count: number) => ({
            role: "user" as const,
            content: Array.from({ length: count }, (_, n) => ({
                type: "image" as const,
                source: {
                    type: "base64" as const,
                    media_type: "image/png",
                    data: `${from + n}`,
                },
            })),
        });
        const chat = messagesToChatRequest(
            {
                model,
                max_tokens: 32,
                messages: [
                    images(0, old),
                    { role: "assistant", content: "Seen." },
                    images(old, fresh),
                ],
            },
            10,
        );
        const kept = JSON.stringify(chat.messages).match(/base64,\d+/g);
        expect(kept).toEqual(
            Array.from(
                { length: old + fresh - dropped },
                (_, n) => `base64,${n + dropped}`,
            ),
        );
    });

    describe("images in a resent Responses conversation", () => {
        const astra = "openai/gpt-6.3-astra";
        const limit = TEXT_SERVICES[astra].maxReferenceImages as number;
        const image = (n: number) => ({
            type: "input_image",
            image_url: `data:image/png;base64,${n}`,
        });
        const user = (...content: unknown[]) => ({ role: "user", content });
        const ask = { type: "input_text", text: "Continue." };
        const toolImages = (count: number, type = "custom_tool_call") =>
            Array.from({ length: count }, (_, n) => [
                {
                    type,
                    call_id: `call_${n}`,
                    name: "view_image",
                    ...(type === "function_call"
                        ? { arguments: "{}" }
                        : { input: `shot${n}.png` }),
                },
                {
                    type: `${type}_output`,
                    call_id: `call_${n}`,
                    output: [image(n)],
                },
            ]).flat();
        const reply = {
            role: "assistant",
            content: [{ type: "output_text", text: "Seen." }],
        };
        const userImages = (count: number) =>
            Array.from({ length: count }, (_, n) => [
                user(image(n)),
                reply,
            ]).flat();

        async function send(input: unknown[], packBalance = 100) {
            const caller = await createTestApiKey({ user: { packBalance } });
            const { providerBodies } = mockUpstream();
            const { response, text } = await call(
                "/v1/responses",
                { model: astra, input, max_output_tokens: 100 },
                caller.key,
            );
            const sent = JSON.stringify(providerBodies[0]?.input ?? []);
            return {
                status: response.status,
                text,
                providerBodies,
                images: (sent.match(/base64,\d+/g) ?? []).map((url) =>
                    Number(url.slice("base64,".length)),
                ),
                notes:
                    sent.split(`[image omitted: over the ${limit}-image limit]`)
                        .length - 1,
            };
        }
        const range = (from: number, to: number) =>
            Array.from({ length: to - from }, (_, n) => from + n);

        it("keeps all 11 tool images before a text-only turn", async () => {
            const result = await send([...toolImages(11), user(ask)]);
            expect(result.status, result.text).toBe(200);
            expect(result.images).toEqual(range(0, 11));
            expect(result.notes).toBe(0);
        });

        it.each([
            ["custom tool outputs", toolImages(limit + 2)],
            ["function outputs", toolImages(limit + 2, "function_call")],
            ["user messages", userImages(limit + 2)],
        ])("replaces the oldest images in %s", async (_, history) => {
            const result = await send([...history, user(ask)]);
            expect(result.status, result.text).toBe(200);
            expect(result.images).toEqual(range(10, limit + 2));
            expect(result.notes).toBe(10);
        });

        it.each([
            [1, 10],
            [10, 10],
            [11, 20],
        ])(
            "moves the cut once per block: %i over drops %i",
            (over, dropped) => {
                const { input } = limitInputImages(
                    { input: toolImages(limit + over) },
                    limit,
                );
                expect(JSON.stringify(input).match(/base64,\d+/g)).toEqual(
                    range(dropped, limit + over).map((n) => `base64,${n}`),
                );
            },
        );

        it("makes room for every image in the newest turn", async () => {
            const newest = range(100, 100 + limit).map(image);
            const result = await send([
                ...toolImages(3),
                reply,
                user(...newest, ask),
            ]);
            expect(result.status, result.text).toBe(200);
            expect(result.images).toEqual(range(100, 100 + limit));
            expect(result.notes).toBe(3);
        });

        it("treats a compaction item as model output", async () => {
            const history = range(0, limit).map((n) => user(image(n)));
            const compaction = {
                type: "compaction",
                encrypted_content: "opaque",
            };
            const result = await send([
                ...history,
                compaction,
                user(image(limit), ask),
            ]);
            expect(result.status, result.text).toBe(200);
            expect(result.images).toEqual(range(10, limit + 1));
        });

        it("sets aside credit only for the images it sends", async () => {
            // At most $0.0615 an image: 41 fit in $3, 50 do not.
            const result = await send(
                [...toolImages(limit + 1), reply, user(ask)],
                3,
            );
            expect(result.status, result.text).toBe(200);
            expect(result.images).toEqual(range(10, limit + 1));
        });

        it("rejects a newest turn that alone exceeds the limit", async () => {
            const newest = range(100, 101 + limit).map(image);
            const result = await send([
                ...toolImages(3),
                reply,
                user(...newest, ask),
            ]);
            expect(result.status, result.text).toBe(400);
            expect(result.text).toContain(
                `This model supports at most ${limit} reference images`,
            );
            expect(result.providerBodies).toEqual([]);
        });
    });

    it("preserves thinking signatures through response validation", async () => {
        const caller = await createTestApiKey({ user: { tierBalance: 100 } });
        mockUpstream({ withThinking: true });
        const { response, text } = await call(
            "/v1/messages",
            {
                model,
                max_tokens: 32,
                messages: [{ role: "user", content: "signed thinking" }],
            },
            caller.key,
        );
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text).content).toContainEqual({
            type: "thinking",
            thinking: "A plan",
            signature: "provider-signature",
        });
    });

    it("preserves the existing zero-cost empty-wallet notice", async () => {
        const caller = await createTestApiKey();
        const { providerBodies, events } = mockUpstream();
        const { response, text } = await call(
            "/v1/messages",
            {
                model,
                max_tokens: 32,
                messages: [{ role: "user", content: "empty wallet" }],
            },
            caller.key,
        );
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text)).toMatchObject({
            type: "message",
            usage: { input_tokens: 0, output_tokens: 0 },
        });
        expect(text).toContain("top up");
        expect(providerBodies).toEqual([]);
        expect(events.filter((event) => event.isBilledUsage)).toEqual([]);
    });

    it("preserves provider refusal text in the Messages response", async () => {
        // Refusal-only Responses output is valid; Messages clients display it
        // as assistant text rather than a separate refusal field.
        const completion = responsesToChatCompletion(
            {
                id: "resp_refusal",
                status: "completed",
                output: [
                    {
                        type: "message",
                        role: "assistant",
                        content: [
                            {
                                type: "refusal",
                                refusal: "I cannot fulfill this request.",
                            },
                        ],
                    },
                ],
                usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
            },
            model,
            new URL("https://api.openai.com/v1/responses"),
        );
        const routes = createMessagesRoutes(() => Response.json(completion));
        const response = await routes.request(
            "https://gen.pollinations.ai/v1/messages",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model,
                    max_tokens: 32,
                    messages: [
                        {
                            role: "user",
                            content: "A request the provider declines",
                        },
                    ],
                }),
            },
            env,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            role: "assistant",
            content: [{ type: "text", text: "I cannot fulfill this request." }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 7 },
        });
    });

    it("passes safe from the query and the JSON body to Chat", async () => {
        const sent: { safe: string | null; body: Record<string, unknown> }[] =
            [];
        const routes = createMessagesRoutes(async (request) => {
            sent.push({
                safe: new URL(request.url).searchParams.get("safe"),
                body: await request.json(),
            });
            return Response.json({}, { status: 400 });
        });
        const post = (query: string, body: object) =>
            routes.request(
                `https://gen.pollinations.ai/v1/messages${query}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model,
                        max_tokens: 32,
                        messages: [{ role: "user", content: "hi" }],
                        ...body,
                    }),
                },
                env,
            );
        await post("?beta=true&safe=privacy", {});
        await post("", { safe: "privacy,secrets" });
        await post("", { safe: true });

        expect(sent[0].safe).toBe("privacy");
        expect(sent[0].body).not.toHaveProperty("safe");
        expect(sent[1].body.safe).toBe("privacy,secrets");
        expect(sent[2].body.safe).toBe("true");
    });

    it("preserves rate-limit status and Retry-After", async () => {
        const routes = createMessagesRoutes(() =>
            Response.json(
                { error: { message: "Try again later" } },
                { status: 429, headers: { "Retry-After": "2" } },
            ),
        );
        const response = await routes.request(
            "https://gen.pollinations.ai/v1/messages",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model,
                    max_tokens: 32,
                    messages: [{ role: "user", content: "hi" }],
                }),
            },
            env,
        );
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("2");
        expect(await response.json()).toEqual({
            type: "error",
            error: { type: "rate_limit_error", message: "Try again later" },
        });
    });

    it("lists /v1/messages for text models only", async () => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/models"),
            env,
            ctx,
        );
        const { data } = (await response.json()) as {
            data: { id: string; supported_endpoints: string[] }[];
        };
        await waitOnExecutionContext(ctx);
        const endpoints = (id: string) =>
            data.find((entry) => entry.id === id)?.supported_endpoints;
        expect(endpoints(model)).toContain("/v1/messages");
        expect(endpoints("tongyi-mai/z-image-turbo")).toBeDefined();
        expect(endpoints("tongyi-mai/z-image-turbo")).not.toContain(
            "/v1/messages",
        );
    });

    it.each([
        [
            "/v1/messages",
            { max_tokens: 256, messages: [{ role: "user", content: "hi" }] },
        ],
        [
            "/v1/chat/completions",
            { messages: [{ role: "user", content: "hi" }] },
        ],
        ["/v1/responses", { input: "hi" }],
    ] as const)(
        "rejects an empty model on %s before any charge",
        async (path, body) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 100 },
            });
            const { events, providerBodies } = mockUpstream();
            const { response, text } = await call(
                path,
                { ...body, model: "" },
                caller.key,
            );
            expect(response.status, text).toBe(400);
            expect(providerBodies).toEqual([]);
            expect(events).toEqual([]);
            const balance = await getUserBalance(
                drizzle(env.DB),
                caller.userId,
            );
            expect(balance.tierBalance).toBe(100);
        },
    );
});

it.each([false, true])(
    "preserves max_tokens with a complete and a truncated call (stream=%s)",
    async (stream) => {
        const calls = [
            {
                id: "complete",
                type: "function" as const,
                function: { name: "Write", arguments: '{"path":"a"}' },
            },
            {
                id: "cut",
                type: "function" as const,
                function: { name: "Write", arguments: '{"path":' },
            },
        ];
        if (!stream) {
            const result = chatToMessagesResponse(
                {
                    id: "mixed",
                    object: "chat.completion",
                    created: 1,
                    choices: [
                        {
                            finish_reason: "length",
                            message: {
                                role: "assistant",
                                content: null,
                                tool_calls: calls,
                            },
                        },
                    ],
                    usage,
                },
                model,
            );
            expect(result.content).toEqual([
                {
                    type: "tool_use",
                    id: "complete",
                    name: "Write",
                    input: { path: "a" },
                },
            ]);
            expect(result.stop_reason).toBe("max_tokens");
        } else {
            const events = await translateStream([
                {
                    choices: [
                        {
                            delta: {
                                tool_calls: calls.map((call, index) => ({
                                    ...call,
                                    index,
                                })),
                            },
                        },
                    ],
                },
                { choices: [{ delta: {}, finish_reason: "length" }], usage },
                "[DONE]",
            ]);
            expect(
                events.filter((event) => event.type === "content_block_start"),
            ).toMatchObject([
                { content_block: { type: "tool_use", id: "complete" } },
            ]);
            expect(
                events.find((event) => event.type === "message_delta"),
            ).toMatchObject({ delta: { stop_reason: "max_tokens" } });
        }
    },
);

it("does not invent empty arguments when length stops before tool input", () => {
    const result = chatToMessagesResponse(
        {
            id: "empty",
            object: "chat.completion",
            created: 1,
            choices: [
                {
                    finish_reason: "length",
                    message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                            {
                                id: "cut",
                                type: "function",
                                function: { name: "Write", arguments: "" },
                            },
                        ],
                    },
                },
            ],
            usage,
        },
        model,
    );
    expect(result.content).toEqual([]);
    expect(result.stop_reason).toBe("max_tokens");
});

describe("Messages finish_reason error handling", () => {
    it.each(["error", "stop"])(
        "returns 502 for nested choice.error with finish_reason %s",
        async (finishReason) => {
            const routes = createMessagesRoutes(() =>
                Response.json({
                    id: "err",
                    object: "chat.completion",
                    created: 1,
                    choices: [
                        {
                            finish_reason: finishReason,
                            message: {
                                role: "assistant",
                                content: "partial answer",
                            },
                            error: { message: "  Upstream provider aborted  " },
                        },
                    ],
                    usage,
                }),
            );
            const response = await routes.request(
                "https://gen.pollinations.ai/v1/messages",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model,
                        max_tokens: 32,
                        messages: [{ role: "user", content: "hi" }],
                    }),
                },
                env,
            );
            expect(response.status).toBe(502);
            await expect(response.json()).resolves.toEqual({
                type: "error",
                error: {
                    type: "api_error",
                    message: "Upstream provider aborted",
                },
            });
        },
    );

    it.each([
        {
            name: "nested choice.error",
            chunks: [
                { choices: [{ delta: { content: "partial" } }] },
                {
                    choices: [
                        {
                            delta: {},
                            finish_reason: "stop",
                            error: { message: "Stream provider aborted" },
                        },
                    ],
                },
            ],
            expectedMessage: "Stream provider aborted",
        },
        {
            name: "finish_reason error without [DONE]",
            chunks: [
                { choices: [{ delta: { content: "partial" } }] },
                { choices: [{ delta: {}, finish_reason: "error" }], usage },
            ],
            expectedMessage:
                "Chat Completions provider failed to complete the response",
        },
    ])(
        "emits an error event instead of end_turn for streaming $name",
        async ({ chunks, expectedMessage }) => {
            const events = await translateStream(chunks);
            expect(events.some((e) => e.type === "message_delta")).toBe(false);
            expect(events.some((e) => e.type === "message_stop")).toBe(false);
            expect(events.at(-1)).toEqual({
                type: "error",
                error: { type: "api_error", message: expectedMessage },
            });
        },
    );
});
