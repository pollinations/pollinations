import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test as workerTest } from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { generateOpenAISpeech } from "../src/routes/audio.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

describe("Azure TTS", () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([
        ["openai/tts-1", "tts"],
        ["openai/tts-1-hd", "tts-hd"],
        ["openai/tts-1:openai", null],
        ["openai/tts-1-hd:openai", null],
    ] as const)(
        "routes %s to the serving provider and bills characters",
        async (modelName, deployment) => {
            const fetchMock = vi.fn().mockResolvedValue(
                new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "content-type": "audio/mpeg" },
                }),
            );
            vi.stubGlobal("fetch", fetchMock);

            const response = await generateOpenAISpeech({
                modelName,
                text: "Hi 🌻",
                voice: "alloy",
                responseFormat: "mp3",
                apiKey: "test-key",
            });

            const request = new Request(
                fetchMock.mock.calls[0][0],
                fetchMock.mock.calls[0][1],
            );
            if (deployment) {
                expect(request.url).toContain(
                    `/deployments/${deployment}/audio/speech`,
                );
                expect(request.headers.get("api-key")).toBe("test-key");
            } else {
                expect(request.url).toBe(
                    "https://api.openai.com/v1/audio/speech",
                );
                expect(request.headers.get("Authorization")).toBe(
                    "Bearer test-key",
                );
            }
            await expect(request.json()).resolves.toEqual({
                model: modelName.slice("openai/".length).split(":")[0],
                input: "Hi 🌻",
                voice: "alloy",
                response_format: "mp3",
            });
            expect(response.headers.get("x-model-used")).toBe(modelName);
            expect(
                response.headers.get("x-usage-completion-audio-tokens"),
            ).toBe("4");
        },
    );

    it("serves application/octet-stream speech labelled by response_format", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "content-type": "application/octet-stream" },
                }),
            ),
        );

        const response = await generateOpenAISpeech({
            modelName: "openai/tts-1",
            text: "hello",
            voice: "alloy",
            responseFormat: "mp3",
            apiKey: "test-key",
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/mpeg");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
            new Uint8Array([1, 2, 3]),
        );
    });

    it("forwards the OpenAI speed parameter", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(new Response(new Uint8Array([1])));
        vi.stubGlobal("fetch", fetchMock);

        await generateOpenAISpeech({
            modelName: "openai/tts-1",
            text: "Hi",
            voice: "alloy",
            responseFormat: "mp3",
            speed: 1.5,
            apiKey: "test-key",
        });

        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
            speed: 1.5,
        });
    });
});

workerTest(
    "uses direct OpenAI speech when Azure rate limits",
    async ({ paidApiKey }) => {
        const hosts: string[] = [];
        const fetch = globalThis.fetch;
        const spy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                const request = new Request(input, init);
                const url = new URL(request.url);
                if (!url.pathname.endsWith("/audio/speech"))
                    return fetch(input, init);
                hosts.push(url.hostname);
                if (url.hostname !== "api.openai.com") {
                    return new Response("rate limited", { status: 429 });
                }
                expect(request.headers.get("authorization")).toBe(
                    `Bearer ${env.OPENAI_API_KEY}`,
                );
                await expect(request.json()).resolves.toMatchObject({
                    model: "tts-1",
                    speed: 1.5,
                });
                return new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "content-type": "audio/mpeg" },
                });
            });
        const ctx = createExecutionContext();
        try {
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/v1/audio/speech", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${paidApiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "tts-1",
                        input: `Speech fallback ${crypto.randomUUID()}`,
                        speed: 1.5,
                    }),
                }),
                withInlineGenerationCoordinator(env),
                ctx,
            );
            expect(response.status).toBe(200);
            expect(hosts).toEqual([
                "myceli-prod-swedencentral.openai.azure.com",
                "api.openai.com",
            ]);
            expect(response.headers.get("x-model-used")).toBe(
                "openai/tts-1:openai",
            );
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(
                new Uint8Array([1, 2, 3]),
            );
        } finally {
            await waitOnExecutionContext(ctx);
            spy.mockRestore();
        }
    },
);

workerTest(
    "rejects a non-default speed on models without speed control",
    async ({ paidApiKey }) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenlabs/eleven-v3",
                    input: "Do not call the provider.",
                    speed: 1.5,
                }),
            }),
            withInlineGenerationCoordinator(env),
            ctx,
        );

        try {
            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message: expect.stringContaining(
                        "only supported by openai/tts-1",
                    ),
                },
            });
        } finally {
            await waitOnExecutionContext(ctx);
        }
    },
);

workerTest(
    "rejects a speed outside the documented 0.25-4 range",
    async ({ paidApiKey }) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "openai/tts-1",
                    input: "Do not call the provider.",
                    speed: 10,
                }),
            }),
            withInlineGenerationCoordinator(env),
            ctx,
        );

        try {
            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message: expect.stringContaining("speed"),
                },
            });
        } finally {
            await waitOnExecutionContext(ctx);
        }
    },
);
