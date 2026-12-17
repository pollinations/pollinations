import { afterEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client";

describe("sync audio timeout policy", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it.each(["audio", "audioSpeech", "audioSpeechWithTimestamps", "audioTransform"] as const)(
        "%s uses imageTimeout instead of textTimeout",
        async (method) => {
            vi.useFakeTimers();
            vi.stubGlobal(
                "fetch",
                vi.fn((_url: string, init: RequestInit) =>
                    new Promise<Response>((_resolve, reject) => {
                        init.signal?.addEventListener("abort", () =>
                            reject(new DOMException("Aborted", "AbortError")),
                        );
                    }),
                ),
            );
            const client = new Pollinations({
                apiKey: "local-test",
                baseUrl: "https://example.test",
                timeout: 5_000,
                textTimeout: 5_000,
                imageTimeout: 50,
            });
            let rejection: unknown;
            const request = method === "audio"
                ? client.audio("hello")
                : method === "audioSpeech"
                  ? client.audioSpeech("hello")
                  : method === "audioSpeechWithTimestamps"
                    ? client.audioSpeechWithTimestamps("hello")
                    : (client as any).audioTransform("https://example.test/a.mp3", {});
            request.catch((error: unknown) => {
                rejection = error;
            });
            await vi.advanceTimersByTimeAsync(50);
            expect(rejection).toMatchObject({
                code: "TIMEOUT",
                status: 408,
                message: "Request timed out after 50ms",
            });
        },
    );
});
