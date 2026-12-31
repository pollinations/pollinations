import { afterEach, describe, expect, it, vi } from "vitest";
import { transcribeMai } from "../src/audio/mai-transcription.ts";
import { transcribeWithGpt } from "../src/routes/audio.ts";

describe("transcribeWithGpt", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it("forwards OpenAI transcription options and bills provider duration", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                text: "hello from Azure",
                usage: { type: "duration", seconds: 60 },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithGpt({
            file: new File(["audio"], "audio.wav", { type: "audio/wav" }),
            language: "en",
            prompt: "Pollinations",
            responseFormat: "json",
            temperature: 0.2,
            apiKey: "test-key",
            modelId: "openai/gpt-transcribe",
        });

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            "https://myceli-prod-swedencentral.openai.azure.com/openai/deployments/test-gpt-transcribe/audio/transcriptions?api-version=2025-04-01-preview",
        );
        expect(init.headers).toEqual({
            "api-key": "test-key",
            "Content-Type": expect.stringContaining("multipart/form-data"),
        });
        const form = await new Response(init.body, init).formData();
        expect(form.get("model")).toBe("gpt-transcribe");
        expect(form.get("language")).toBe("en");
        expect(form.get("prompt")).toBe("Pollinations");
        expect(form.get("response_format")).toBe("json");
        expect(form.get("temperature")).toBe("0.2");
        expect(form.get("file")).toBeInstanceOf(File);

        expect(response.headers.get("x-model-used")).toBe(
            "openai/gpt-transcribe",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("60");
        await expect(response.json()).resolves.toEqual({
            text: "hello from Azure",
            usage: { type: "duration", seconds: 60 },
        });
    });

    it("uses the direct OpenAI endpoint and bills its reported duration", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                text: "hello",
                usage: { type: "duration", seconds: 60 },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const response = await transcribeWithGpt({
            file: new File(["audio"], "audio.wav"),
            responseFormat: "text",
            apiKey: "test-key",
            modelId: "openai/gpt-transcribe:openai",
        });
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
        expect(init.headers).toEqual({
            Authorization: "Bearer test-key",
            "Content-Type": expect.stringContaining("multipart/form-data"),
        });
        const form = await new Response(init.body, init).formData();
        expect(form.get("model")).toBe("gpt-transcribe");
        expect(form.get("response_format")).toBe("json");
        expect(response.headers.get("x-model-used")).toBe(
            "openai/gpt-transcribe:openai",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("60");
        expect(await response.text()).toBe("hello");
    });

    it("answers text from Azure's json, which carries the billed duration", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                text: "hello from Azure",
                usage: { type: "duration", seconds: 60 },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithGpt({
            file: new File(["audio"], "audio.wav"),
            responseFormat: "text",
            apiKey: "test-key",
            modelId: "openai/gpt-transcribe",
        });

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        const form = await new Response(init.body, init).formData();
        expect(form.get("response_format")).toBe("json");
        expect(response.headers.get("content-type")).toBe(
            "text/plain; charset=utf-8",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("60");
        expect(await response.text()).toBe("hello from Azure");
    });

    it("rejects unsupported response formats before calling Azure", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(
            transcribeWithGpt({
                file: new File(["audio"], "audio.wav"),
                responseFormat: "verbose_json",
                apiKey: "test-key",
                modelId: "openai/gpt-transcribe",
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when Azure omits duration metering", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValueOnce(
                Response.json({
                    text: "hello",
                    usage: { type: "duration" },
                }),
            ),
        );

        await expect(
            transcribeWithGpt({
                file: new File(["audio"], "audio.wav"),
                apiKey: "test-key",
                modelId: "openai/gpt-transcribe",
            }),
        ).rejects.toMatchObject({ status: 502 });
    });
});

describe("MAI request validation", () => {
    it.each([
        { responseFormat: "srt" },
        { responseFormat: "vtt" },
        { responseFormat: "diarized_json" },
        { language: "en" },
        { prompt: "vocabulary hint" },
        { temperature: 0.2 },
    ])(
        "rejects unsupported controls before any provider call: %j",
        async (options) => {
            // An absent credential proves validation runs before provider access.
            await expect(
                transcribeMai({
                    file: new File(["audio"], "audio.wav", {
                        type: "audio/wav",
                    }),
                    modelId: "microsoft/mai-transcribe-2",
                    apiKey: "",
                    ...options,
                }),
            ).rejects.toMatchObject({ status: 400 });
        },
    );
});

describe("MAI 2.5 transcription routing", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("selects the exact Azure checkpoint and uses its reported duration", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                combinedPhrases: [{ text: "hello" }],
                durationMilliseconds: 3870,
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeMai({
            file: new File(["audio"], "audio.wav", { type: "audio/wav" }),
            modelId: "microsoft/mai-transcribe-2.5",
            apiKey: "test-key",
        });

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(new URL(url).pathname).toBe(
            "/speechtotext/transcriptions:transcribe",
        );
        expect(init.headers).toEqual({
            "Ocp-Apim-Subscription-Key": "test-key",
            "Content-Type": expect.stringContaining("multipart/form-data"),
        });
        const form = await new Response(init.body, init).formData();
        expect(JSON.parse(form.get("definition") as string)).toMatchObject({
            enhancedMode: { model: "MAI-Transcribe-2.5" },
        });
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe(
            "3.87",
        );
    });

    it("selects the same checkpoint through Vercel", async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            Response.json({
                text: "hello",
                durationInSeconds: 60,
                providerMetadata: { gateway: { cost: 0.0016667 } },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeMai({
            file: new File(["audio"], "audio.wav", { type: "audio/wav" }),
            modelId: "microsoft/mai-transcribe-2.5:vercel",
            apiKey: "test-key",
        });

        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
            "https://ai-gateway.vercel.sh/v4/ai/transcription-model",
        );
        expect(init.headers).toMatchObject({
            Authorization: "Bearer test-key",
            "ai-model-id": "microsoft/mai-transcribe-2.5",
        });
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("60");
    });
});
