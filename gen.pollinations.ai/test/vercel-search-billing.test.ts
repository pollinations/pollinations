import { UpstreamError } from "@shared/error.ts";
import { describe, expect, it, vi } from "vitest";
import { callVercelSearch } from "../src/text/vercelSearch.ts";

describe("callVercelSearch Step-1 billedUsage preservation", () => {
    it("attaches Step-1 billedUsage when Step-2 formatting fails with HTTP 400", async () => {
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({
                    id: "step1",
                    object: "chat.completion",
                    created: 1,
                    model: "gemini-2.5",
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: "assistant",
                                content: "Facts with URL",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 100,
                        completion_tokens: 200,
                        total_tokens: 300,
                        cost: 0.02,
                    },
                }),
            )
            .mockResolvedValueOnce(
                Response.json(
                    { error: { message: "Invalid json_schema" } },
                    { status: 400 },
                ),
            );

        await expect(
            callVercelSearch(
                [{ role: "user", content: "find news" }],
                {
                    model: "google/gemini-2.5-flash-lite:search",
                    tools: [{ type: "function", function: { name: "search" } }],
                    response_format: { type: "json_object" },
                } as never,
                {
                    endpoint: () =>
                        "https://gateway.example/v1/chat/completions",
                    authHeaders: () => ({}),
                    fetcher,
                } as never,
            ),
        ).rejects.toSatisfy((err: unknown) => {
            return (
                err instanceof UpstreamError &&
                err.status === 400 &&
                err.billedUsage?.promptTextTokens === 100 &&
                err.billedUsage?.completionTextTokens === 200
            );
        });
    });

    it("attaches Step-1 billedUsage when Step-1 returns empty content", async () => {
        const fetcher = vi.fn().mockResolvedValueOnce(
            Response.json({
                id: "step1-empty",
                object: "chat.completion",
                created: 1,
                model: "gemini-2.5",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "   " },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 50,
                    completion_tokens: 25,
                    total_tokens: 75,
                    cost: 0.01,
                },
            }),
        );

        await expect(
            callVercelSearch(
                [{ role: "user", content: "find news" }],
                {
                    model: "google/gemini-2.5-flash-lite:search",
                    tools: [{ type: "function", function: { name: "search" } }],
                    response_format: { type: "json_object" },
                } as never,
                {
                    endpoint: () =>
                        "https://gateway.example/v1/chat/completions",
                    authHeaders: () => ({}),
                    fetcher,
                } as never,
            ),
        ).rejects.toSatisfy((err: unknown) => {
            return (
                err instanceof UpstreamError &&
                err.status === 502 &&
                err.billedUsage?.promptTextTokens === 50 &&
                err.billedUsage?.completionTextTokens === 25
            );
        });
    });
});
