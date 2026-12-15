import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    FFMPEG_MCP_MAX_RUN_MS,
    FFMPEG_MCP_REQUEST_TIMEOUT_MS,
    getMcpServerDefinition,
} from "@shared/registry/mcp.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { fetchMcpBinding } from "../src/utils/mcp-timeout.ts";

afterEach(() => {
    vi.useRealTimers();
});

describe("fetchMcpBinding", () => {
    it("returns the response and clears the timer when the binding answers", async () => {
        vi.useFakeTimers();
        let signal: AbortSignal | undefined;
        const response = new Response("ok");
        const pending = fetchMcpBinding(
            {
                fetch: async (request) => {
                    signal = request.signal;
                    return response;
                },
            },
            new Request("https://mcp.internal/", { method: "POST" }),
            FFMPEG_MCP_REQUEST_TIMEOUT_MS,
            "FFmpeg",
        );

        await expect(pending).resolves.toBe(response);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(FFMPEG_MCP_REQUEST_TIMEOUT_MS);
        expect(signal?.aborted).toBe(false);
    });

    it("rejects with 504 and aborts a binding that does not answer in time", async () => {
        vi.useFakeTimers();
        let signal: AbortSignal | undefined;
        const pending = fetchMcpBinding(
            {
                fetch: (request) => {
                    signal = request.signal;
                    return new Promise<Response>(() => {});
                },
            },
            new Request("https://mcp.internal/", { method: "POST" }),
            FFMPEG_MCP_REQUEST_TIMEOUT_MS,
            "FFmpeg",
        );
        const rejection = expect(pending).rejects.toMatchObject({
            status: 504,
            message: "FFmpeg MCP server timed out",
        });

        await vi.advanceTimersByTimeAsync(FFMPEG_MCP_REQUEST_TIMEOUT_MS - 1);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejection;
        expect(signal?.aborted).toBe(true);
    });

    it("calls servers without a configured timeout directly", async () => {
        const request = new Request("https://mcp.internal/", {
            method: "POST",
        });
        const response = new Response("ok");
        const fetch = vi.fn().mockResolvedValue(response);

        await expect(
            fetchMcpBinding({ fetch }, request, undefined, "Test"),
        ).resolves.toBe(response);
        expect(fetch).toHaveBeenCalledWith(request);
    });

    it("configures the FFmpeg gateway timeout above the Worker deadline", () => {
        expect(FFMPEG_MCP_REQUEST_TIMEOUT_MS).toBeGreaterThan(
            FFMPEG_MCP_MAX_RUN_MS,
        );
        expect(getMcpServerDefinition("ffmpeg")?.requestTimeoutMs).toBe(
            FFMPEG_MCP_REQUEST_TIMEOUT_MS,
        );
    });
});

test("times out a hanging FFmpeg MCP call and releases its wallet hold", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const called = Promise.withResolvers<void>();
    let upstreamSignal: AbortSignal | undefined;
    const hang = {
        fetch: (request: Request) => {
            upstreamSignal = request.signal;
            called.resolve();
            return new Promise<Response>(() => {});
        },
    };
    const ctx = createExecutionContext();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const pending = worker.fetch(
            new Request("https://gen.pollinations.ai/mcp/ffmpeg", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "runFfmpeg",
                        arguments: {
                            sources: ["https://media.pollinations.ai/source"],
                            args: ["-i", "input0"],
                            outputExtension: "mp4",
                        },
                    },
                }),
            }),
            {
                ...env,
                FFMPEG_MCP: hang as unknown as typeof env.FFMPEG_MCP,
            },
            ctx,
        );

        await called.promise;
        await vi.advanceTimersByTimeAsync(FFMPEG_MCP_REQUEST_TIMEOUT_MS - 1);
        expect(upstreamSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        const response = await pending;
        expect(response.status).toBe(504);
        expect(await response.json()).toMatchObject({
            status: 504,
            error: { message: "FFmpeg MCP server timed out" },
        });
        expect(upstreamSignal?.aborted).toBe(true);
        await waitOnExecutionContext(ctx);
    } finally {
        vi.useRealTimers();
    }

    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 1,
    });
});
