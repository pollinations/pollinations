import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test as workerTest } from "@shared/test/fixtures/index.ts";
import { afterEach, expect, vi } from "vitest";
import worker from "../../src/index.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const MODEL = "elevenlabs/voice-design-v4";
const DESIGN_URL = "https://api.elevenlabs.io/v1/text-to-voice/design";
const VOICE = "A calm older sailor with a low, gravelly voice.";
// 100 characters, 101 UTF-16 units: the provider bills characters.
const TEXT = `😀${"a".repeat(99)}`;

afterEach(() => vi.restoreAllMocks());

/** Answers like ElevenLabs; each call returns different audio. */
function mockElevenLabs(respond?: () => Response) {
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith(DESIGN_URL)) {
            requests.push(request.clone() as Request);
            if (respond) return respond();
            const { text } = (await request.json()) as { text: string };
            const previews = [requests.length, 98, 99].map((byte) => ({
                audio_base_64: btoa(String.fromCharCode(byte)),
                media_type: "audio/mpeg",
            }));
            return Response.json({ text, previews });
        }
        if (
            request.url.startsWith(
                "https://api.europe-west2.gcp.tinybird.co/",
            ) ||
            request.url.startsWith("http://localhost:7181/")
        )
            return Response.json({ data: [] });
        throw new Error(`Unexpected fetch: ${request.url}`);
    });
    return requests;
}

async function send(path: string, key: string, body?: object) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, {
            method: body ? "POST" : "GET",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: body && JSON.stringify(body),
        }),
        withInlineGenerationCoordinator({
            ...env,
            ELEVENLABS_API_KEY: "test-eleven-key",
        } as unknown as CloudflareBindings),
        ctx,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    await waitOnExecutionContext(ctx);
    return { response, bytes, text: new TextDecoder().decode(bytes) };
}

const speech = (key: string, fields: object) =>
    send("/v1/audio/speech", key, {
        model: MODEL,
        input: TEXT,
        instructions: VOICE,
        ...fields,
    });

workerTest(
    "returns one designed voice on both speech routes and bills characters",
    async ({ paidApiKey }) => {
        const requests = mockElevenLabs();
        const query = new URLSearchParams({
            model: MODEL,
            instructions: VOICE,
            response_format: "opus",
            seed: "42",
        });
        const results = [
            await speech(paidApiKey, {
                voice: "alloy",
                response_format: "opus",
                seed: 42,
            }),
            await send(
                `/audio/${encodeURIComponent(TEXT)}?${query}`,
                paidApiKey,
            ),
        ];

        for (const [index, { response, bytes }] of results.entries()) {
            expect(response.status).toBe(200);
            expect(bytes).toEqual(new Uint8Array([index + 1]));
            expect(response.headers.get("content-type")).toBe("audio/mpeg");
            expect(
                response.headers.get("x-usage-completion-audio-tokens"),
            ).toBe("100");
            expect(requests[index].url).toBe(
                `${DESIGN_URL}?output_format=opus_48000_128`,
            );
            await expect(requests[index].json()).resolves.toEqual({
                model_id: "eleven_ttv_v4",
                voice_description: VOICE,
                text: TEXT,
                seed: 42,
            });
        }
        expect(requests).toHaveLength(2);
    },
);

workerTest(
    "never serves one description's voice for another",
    async ({ paidApiKey }) => {
        const requests = mockElevenLabs();
        const first = await speech(paidApiKey, { seed: 1 });
        const repeat = await speech(paidApiKey, { seed: 1 });
        const other = await speech(paidApiKey, {
            seed: 1,
            instructions: `${VOICE} She whispers.`,
        });

        expect(repeat.response.headers.get("x-cache")).toBe("HIT");
        expect(repeat.bytes).toEqual(first.bytes);
        expect(other.response.headers.get("x-cache")).toBe("MISS");
        expect(other.bytes).not.toEqual(first.bytes);
        expect(requests).toHaveLength(2);
    },
);

workerTest.for([
    [{ instructions: undefined }, "needs instructions"],
    [{ instructions: "a".repeat(19) }, "instructions must be 20 to 1000"],
    [{ instructions: "a".repeat(1001) }, "instructions must be 20 to 1000"],
    [{ input: `😀${"a".repeat(98)}` }, "input must be 100 to 1000"],
    [{ input: "a".repeat(1001) }, "input must be 100 to 1000"],
    [{ response_format: "wav" }, "supports mp3, opus, and pcm"],
    [{ voice: "nova" }, "voice is not supported"],
    [{ seed: 2147483648 }, "seed must be at most 2147483647"],
    [{ duration: 10 }, "duration is not supported"],
    [{ prompt_influence: 0 }, "prompt_influence is not supported"],
    [{ speed: 2 }, "speed parameter is only supported"],
    [{ reference_audio: "https://example.com/a.mp3" }, "reference_audio"],
] as const)(
    "rejects %j before calling the provider",
    async ([fields, message], { paidApiKey }) => {
        const requests = mockElevenLabs();
        const { response, text } = await speech(paidApiKey, fields);
        expect(response.status).toBe(400);
        expect(text).toContain(message);
        expect(requests).toHaveLength(0);
    },
);

workerTest.for([
    ["a provider error", () => new Response("{}", { status: 500 })],
    ["no audio", () => Response.json({ text: TEXT, previews: [] })],
] as const)("does not bill %s", async ([, respond], { paidApiKey }) => {
    mockElevenLabs(respond);
    const { response } = await speech(paidApiKey, { seed: 7 });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("x-usage-completion-audio-tokens")).toBeNull();
});
