import type { CreateResponseRequest } from "@shared/schemas/openai.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";
import { genericOpenAIClient } from "../../src/text/genericOpenAIClient.js";
import { callDirectResponses } from "../../src/text/responses/client.js";
import { DIRECT_PROVIDER_TIMEOUT_MS } from "../../src/text/timeLimits.ts";

// AbortSignal.timeout is native: its deadline cannot be read off the signal,
// and vi.useFakeTimers cannot advance it. Every test below therefore spies on
// the static to observe (and clamp) the requested deadlines — 25 ms for the
// never-resolving-fetch cases, 1 s otherwise so no native timer outlives the
// test. The production values are 290 s for generation legs and 10 s for the
// Google token exchange.

const REAL_TIMEOUT = AbortSignal.timeout.bind(AbortSignal);

function clampTimeouts(clampMs: number): void {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
        REAL_TIMEOUT(Math.min(ms, clampMs)),
    );
}

function responsesRequest(): CreateResponseRequest {
    return {
        model: "provider-model",
        input: "Hello",
        stream: false,
        store: false,
        safe: "false",
    };
}

function directResponsesTarget() {
    return {
        authConfigured: true,
        endpoint: "https://provider.test/v1/responses",
        headers: { Authorization: "Bearer test-key" },
        model: "provider-model",
        defaults: {},
    };
}

// getAccessToken() reads a service-account key from the environment; a fresh
// RSA key satisfies importPKCS8 without any network call.
let privateKeyPem: Promise<string> | undefined;
async function stubServiceAccountEnv() {
    privateKeyPem ??= (async () => {
        const pair = await crypto.subtle.generateKey(
            {
                name: "RSASSA-PKCS1-v1_5",
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: "SHA-256",
            },
            true,
            ["sign"],
        );
        const der = new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", pair.privateKey),
        );
        let binary = "";
        for (const byte of der) binary += String.fromCharCode(byte);
        return `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`;
    })();
    vi.stubEnv("GOOGLE_PRIVATE_KEY", await privateKeyPem);
    vi.stubEnv("GOOGLE_PRIVATE_KEY_ID", "test-key-id");
    vi.stubEnv("GOOGLE_CLIENT_EMAIL", "test@example.iam.gserviceaccount.com");
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe("direct provider text leg deadlines", () => {
    it("pins deadline signals on the direct chat, direct Responses, and Google token fetches", async () => {
        const seenInits: (RequestInit | undefined)[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                seenInits.push(init);
                if (
                    new URL(String(input)).hostname === "oauth2.googleapis.com"
                ) {
                    // expires_in 0 leaves the module cache immediately stale, so a
                    // later test's getAccessToken() performs its own exchange.
                    return Response.json({
                        access_token: "test-token",
                        expires_in: 0,
                    });
                }
                return Response.json({
                    choices: [
                        {
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            },
        );
        const deadlineSignals: AbortSignal[] = [];
        const timeoutSpy = vi
            .spyOn(AbortSignal, "timeout")
            .mockImplementation((ms: number) => {
                const signal = REAL_TIMEOUT(Math.min(ms, 1_000));
                deadlineSignals.push(signal);
                return signal;
            });

        await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://provider.test/v1/chat/completions" },
        );
        await callDirectResponses(responsesRequest(), directResponsesTarget());
        await stubServiceAccountEnv();
        await googleCloudAuth.getAccessToken();

        expect(seenInits).toHaveLength(3);
        for (const init of seenInits) {
            expect(init?.redirect).toBe("manual");
            expect(init?.signal).toBeInstanceOf(AbortSignal);
        }
        // Each leg's fetch init carries exactly the deadline signal created
        // for it: the Portkey-convention deadline for both generation legs
        // and the 10 s token-exchange deadline for the Google leg.
        expect(seenInits.map((init) => init?.signal)).toEqual(deadlineSignals);
        expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toEqual([
            DIRECT_PROVIDER_TIMEOUT_MS,
            DIRECT_PROVIDER_TIMEOUT_MS,
            10_000,
        ]);
    });

    it("rejects a silent direct provider within the deadline instead of hanging", async () => {
        clampTimeouts(25);
        vi.spyOn(globalThis, "fetch").mockImplementation(
            (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    signal?.addEventListener("abort", () =>
                        reject(signal.reason),
                    );
                }),
        );

        const chat = genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://provider.test/v1/chat/completions" },
        );
        const responses = callDirectResponses(
            responsesRequest(),
            directResponsesTarget(),
        );

        // The deadline fires as a TimeoutError, which both transports wrap as
        // an upstream failure the fallback chain can advance on.
        await expect(chat).rejects.toMatchObject({
            status: 502,
            name: "TimeoutError",
        });
        await expect(responses).rejects.toMatchObject({
            status: 502,
            name: "TimeoutError",
        });
    });

    it("gives up on the Google token exchange at its deadline", async () => {
        clampTimeouts(25);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
            (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    signal?.addEventListener("abort", () =>
                        reject(signal.reason),
                    );
                }),
        );
        await stubServiceAccountEnv();

        await expect(googleCloudAuth.getAccessToken()).resolves.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
            "https://oauth2.googleapis.com/token",
        );
    });
});
