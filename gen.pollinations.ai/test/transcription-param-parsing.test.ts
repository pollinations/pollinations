import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { parsePositiveInt } from "../src/routes/audio.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

afterEach(teardownFetchMock);

describe("parsePositiveInt", () => {
    it("returns undefined for null/empty input", () => {
        expect(parsePositiveInt(null, "speakers_expected")).toBeUndefined();
        expect(parsePositiveInt("", "speakers_expected")).toBeUndefined();
        expect(parsePositiveInt("   ", "speakers_expected")).toBeUndefined();
    });

    it("accepts positive integers", () => {
        expect(parsePositiveInt("1", "speakers_expected")).toBe(1);
        expect(parsePositiveInt("32", "speakers_expected")).toBe(32);
        expect(parsePositiveInt("999", "speakers_expected")).toBe(999);
    });

    it("rejects non-integers, zero, negatives", () => {
        for (const v of ["0", "-1", "1.5", "abc", "NaN"]) {
            expect(() => parsePositiveInt(v, "speakers_expected")).toThrowError(
                /speakers_expected must be a positive integer/,
            );
        }
    });
});

test.for(["text", "empty"])(
    "transcription rejects a %s file field with 400",
    async (kind, { paidApiKey }) => {
        const mocks = createFetchMock({ tinybird: createMockTinybird() });
        await mocks.enable("tinybird");
        const form = new FormData();
        form.set("model", "google/gemini-3.5-transcribe");
        form.set(
            "file",
            kind === "text"
                ? "not an audio upload"
                : new File([], "empty.wav", { type: "audio/wav" }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/transcriptions", {
                method: "POST",
                headers: { authorization: `Bearer ${paidApiKey}` },
                body: form,
            }),
            withInlineGenerationCoordinator(env),
            ctx,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: {
                message: "The file field must contain a non-empty audio file",
            },
        });
        await waitOnExecutionContext(ctx);
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
    },
);

test("transcription refuses an upload over 50 MB before parsing it", async ({
    paidApiKey,
}) => {
    const mocks = createFetchMock({ tinybird: createMockTinybird() });
    await mocks.enable("tinybird");
    const form = new FormData();
    form.set("model", "google/gemini-3.5-transcribe");
    form.set(
        "file",
        new File([new Uint8Array(51 * 1024 * 1024 + 1)], "long.wav", {
            type: "audio/wav",
        }),
    );
    // Sent with Content-Length, as real clients do.
    const encoded = new Response(form);
    const body = await encoded.arrayBuffer();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/audio/transcriptions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${paidApiKey}`,
                "content-type": encoded.headers.get("content-type") ?? "",
                "content-length": String(body.byteLength),
            },
            body,
        }),
        withInlineGenerationCoordinator(env),
        ctx,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
        error: {
            message: expect.stringContaining("compress the file"),
        },
    });
    await waitOnExecutionContext(ctx);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
});

const WHISPER = "openai/whisper-large-v3";
const MEDICAL = "elevenlabs/scribe-v2-medical";
const MEDICAL_UNSUPPORTED = `${MEDICAL} does not support prompt or temperature.`;

test.for([
    [WHISPER, "temperature", "abc", "temperature must be a number"],
    [WHISPER, "temperature", "0.5abc", "temperature must be a number"],
    [WHISPER, "temperature", "5", "temperature must be between 0 and 1"],
    [WHISPER, "temperature", "-1", "temperature must be between 0 and 1"],
    [MEDICAL, "temperature", "0.5", MEDICAL_UNSUPPORTED],
    [MEDICAL, "prompt", "metoprolol", MEDICAL_UNSUPPORTED],
])(
    "%s rejects %s=%s before calling the provider",
    async ([model, field, value, message], { paidApiKey }) => {
        const mocks = createFetchMock({ tinybird: createMockTinybird() });
        await mocks.enable("tinybird");
        const form = new FormData();
        form.set("model", model);
        form.set(
            "file",
            new File(["audio"], "test.mp3", { type: "audio/mpeg" }),
        );
        form.set(field, value);
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/transcriptions", {
                method: "POST",
                headers: { authorization: `Bearer ${paidApiKey}` },
                body: form,
            }),
            withInlineGenerationCoordinator(env),
            ctx,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: { message },
        });
        await waitOnExecutionContext(ctx);
        const calledUrls = vi
            .mocked(fetch)
            .mock.calls.map(([input]) =>
                input instanceof Request ? input.url : String(input),
            );
        expect(
            calledUrls.filter((url) =>
                /speech-to-text|audio\/transcriptions/.test(url),
            ),
        ).toEqual([]);
        expect(
            mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
        ).toHaveLength(0);
    },
);

test("transcription enforces the API key's allowed models", async ({
    restrictedApiKey,
}) => {
    const mocks = createFetchMock({ tinybird: createMockTinybird() });
    await mocks.enable("tinybird");
    const form = new FormData();
    form.set("model", "google/gemini-3.5-transcribe");
    form.set("file", new File(["audio"], "test.wav", { type: "audio/wav" }));
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/audio/transcriptions", {
            method: "POST",
            headers: { authorization: `Bearer ${restrictedApiKey}` },
            body: form,
        }),
        env,
        ctx,
    );
    expect(response.status).toBe(403);
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(0);
});
