import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    createTestApiKey,
    test as workerTest,
} from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, vi } from "vitest";
import worker from "../../src/index.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const MODEL = "elevenlabs/voice-design-v4";
const DESIGN_URL = "https://api.elevenlabs.io/v1/text-to-voice/design";
const VOICE = "A calm older sailor with a low, gravelly voice.";
// 100 characters, 101 UTF-16 units: the provider bills characters.
const TEXT = `😀${"a".repeat(99)}`;

const FORMATS: Record<string, { type: string; start: string }> = {
    mp3_44100_128: { type: "audio/mpeg", start: "ID3" },
    opus_48000_128: { type: "audio/opus", start: "OggS" },
    pcm_44100: { type: "audio/pcm", start: "" },
};

afterEach(() => vi.restoreAllMocks());

/** Answers like ElevenLabs; each call returns different audio. */
function mockElevenLabs(respond?: () => Response, redacted?: string[]) {
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith(DESIGN_URL)) {
            requests.push(request.clone() as Request);
            if (respond) return respond();
            const { text } = (await request.json()) as { text: string };
            const { type, start } =
                FORMATS[
                    new URL(request.url).searchParams.get("output_format") ?? ""
                ];
            const previews = [requests.length, 98, 99].map((byte) => ({
                audio_base_64: btoa(start + String.fromCharCode(byte)),
                media_type: type,
            }));
            return Response.json({ text, previews });
        }
        if (redacted && request.url.includes("/guardrail/"))
            return Response.json({
                action: "GUARDRAIL_INTERVENED",
                outputs: redacted.map((text) => ({ text })),
                assessments: [
                    {
                        sensitiveInformationPolicy: {
                            piiEntities: [
                                { action: "ANONYMIZED", type: "NAME" },
                            ],
                        },
                    },
                ],
            });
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
            AWS_ACCESS_KEY_ID: "test-access-key",
            AWS_SECRET_ACCESS_KEY: "test-secret-key",
            AWS_REGION: "us-east-1",
            BEDROCK_SENSITIVE_GUARDRAIL_ID: "test-guardrail",
            BEDROCK_SENSITIVE_GUARDRAIL_VERSION: "1",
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
            expect(bytes).toEqual(
                new TextEncoder().encode(
                    `OggS${String.fromCharCode(index + 1)}`,
                ),
            );
            expect(response.headers.get("content-type")).toBe("audio/opus");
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

// 100 characters with 64 emoji: 164 UTF-16 units.
const emojiText = () => crypto.randomUUID() + "😀".repeat(64);
const priceOf = (characters: number) =>
    roundPollenLedgerAmount((characters * 0.1661) / 1000);

async function accountWith(limited: "wallet" | "key", amount: number) {
    const { key, id, userId } = await createTestApiKey({
        expiresIn: 600,
        user: {
            tierBalance: 0,
            packBalance: limited === "wallet" ? amount : 1,
        },
        pollenBudget: limited === "key" ? amount : 1,
    });
    const left = async () => {
        const { packBalance } = await getUserBalance(drizzle(env.DB), userId);
        const row = await env.DB.prepare(
            `SELECT pollen_balance AS budget,
                (SELECT COUNT(*) FROM wallet_hold WHERE user_id = ?1) AS holds
             FROM apikey WHERE id = ?2`,
        )
            .bind(userId, id)
            .first<{ budget: number; holds: number }>();
        return { wallet: packBalance, key: row?.budget, holds: row?.holds };
    };
    return { key, left };
}

workerTest.for(["wallet", "key"] as const)(
    "spends an exact %s budget on emoji",
    async (limited) => {
        const requests = mockElevenLabs();
        const { key, left } = await accountWith(limited, priceOf(100));
        const { response } = await speech(key, { input: emojiText() });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "100",
        );
        expect(requests).toHaveLength(1);
        const after = await left();
        const other = limited === "wallet" ? "key" : "wallet";
        expect(after[limited]).toBeCloseTo(0, 8);
        expect(after[other]).toBeCloseTo(1 - priceOf(100), 8);
        expect(after.holds).toBe(0);
    },
);

workerTest.for(["wallet", "key"] as const)(
    "refuses a %s budget one character short",
    async (limited) => {
        const requests = mockElevenLabs();
        const { key, left } = await accountWith(limited, priceOf(99));
        const { response } = await speech(key, { input: emojiText() });
        expect(response.status).toBe(402);
        expect(requests).toHaveLength(0);
        expect((await left())[limited]).toBeCloseTo(priceOf(99), 8);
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
    ["a short description", [TEXT, "{NAME}"], "instructions must be 20"],
    ["a long description", [TEXT, "a".repeat(1001)], "instructions must be 20"],
    ["a short text", ["{NAME}", VOICE], "input must be 100"],
    ["a long text", ["a".repeat(1001), VOICE], "input must be 100"],
] as const)(
    "rejects %s left by safety redaction",
    async ([, redacted, message], { paidApiKey }) => {
        const requests = mockElevenLabs(undefined, [...redacted]);
        const { response, text } = await speech(paidApiKey, {
            safe: "privacy",
        });
        expect(response.status).toBe(400);
        expect(text).toContain(message);
        expect(text).toContain("after safety redaction");
        expect(requests).toHaveLength(0);
    },
);

workerTest(
    "sends the redacted text and description",
    async ({ paidApiKey }) => {
        const redacted = [`{NAME} ${TEXT}`, `${VOICE} {NAME}`];
        const requests = mockElevenLabs(undefined, redacted);
        const { response } = await speech(paidApiKey, { safe: "privacy" });
        expect(response.status).toBe(200);
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "107",
        );
        await expect(requests[0].json()).resolves.toMatchObject({
            text: redacted[0],
            voice_description: redacted[1],
        });
    },
);

const preview = (audio_base_64: string, media_type: string) => () =>
    Response.json({ text: TEXT, previews: [{ audio_base_64, media_type }] });

workerTest.for([
    ["mp3", "a provider error", () => new Response("{}", { status: 500 })],
    ["mp3", "no audio", () => Response.json({ text: TEXT, previews: [] })],
    ["pcm", "Base64 with no bytes", preview("!!!!", "audio/pcm")],
    ["pcm", "partly invalid Base64", preview("AAAA!!!!", "audio/pcm")],
    ["opus", "an mp3 label", preview(btoa("OggS1"), "audio/mpeg")],
    ["opus", "mp3 bytes", preview(btoa("ID31"), "audio/opus")],
    ["mp3", "bytes that are not audio", preview(btoa("oops"), "audio/mpeg")],
] as const)(
    "does not bill %s with %s",
    async ([response_format, , respond], { paidApiKey }) => {
        mockElevenLabs(respond);
        const { response } = await speech(paidApiKey, { response_format });
        expect(response.status).toBeGreaterThanOrEqual(500);
        expect(
            response.headers.get("x-usage-completion-audio-tokens"),
        ).toBeNull();
    },
);

workerTest.for(["/v1/chat/completions", "/v1/responses"])(
    "is not offered on %s, which cannot carry a voice description",
    async (path, { paidApiKey }) => {
        const requests = mockElevenLabs();
        const { text: catalog } = await send("/v1/models", paidApiKey);
        const model = JSON.parse(catalog).data.find(
            ({ id }: { id: string }) => id === MODEL,
        );
        expect(model.supported_endpoints).toEqual([
            "/audio/{text}",
            "/v1/audio/speech",
        ]);

        const body = path.endsWith("responses")
            ? { input: TEXT }
            : { messages: [{ role: "user", content: TEXT }] };
        const { response } = await send(path, paidApiKey, {
            model: MODEL,
            ...body,
        });
        expect(response.status).toBe(400);
        expect(requests).toHaveLength(0);
    },
);
