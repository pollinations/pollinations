import { env } from "cloudflare:test";
import {
    getPriceDefinitionForModel,
    getRegistryModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { ImageParamsSchema } from "../src/image/params.ts";
import { quoteMediaRequest } from "../src/image/quote.ts";
import { authFromSnapshot } from "../src/middleware/auth.ts";
import { resolveModelDefinition } from "../src/middleware/model.ts";
import { getPaidRequestHoldQuote } from "../src/utils/paid-request-hold.ts";

async function quote(
    model: ModelName,
    input: Record<string, unknown>,
    options: {
        fallback?: ModelName;
        configuredFallbacks?: boolean;
        byop?: boolean;
        rawSpeech?: boolean;
        media?: boolean;
    } = {},
) {
    const definition = getRegistryModelDefinition(model);
    const requested = options.fallback ? `${model},${options.fallback}` : model;
    const path = options.rawSpeech ? "/v1/audio/speech" : "/preview";
    const app = new Hono<Env>()
        .use(
            authFromSnapshot({
                user: { id: "payer", tier: "seed" },
                apiKey: { id: "key", byopMarkupApplies: options.byop },
            }),
        )
        .post(path, async (c) => {
            if (!options.rawSpeech) c.req.addValidatedData("json", input);
            c.set(
                "model",
                options.fallback || options.configuredFallbacks
                    ? await resolveModelDefinition(
                          requested,
                          "generate.text",
                          env,
                      )
                    : { requested, resolved: model, definition },
            );
            if (options.media)
                c.set("balance", {
                    getBalance: async () => {
                        throw new Error("Preview must not load balances");
                    },
                    requestPrice: ({ resolved, definition }) =>
                        quoteMediaRequest(
                            resolved,
                            definition,
                            ImageParamsSchema.parse({
                                model: resolved,
                                ...input,
                            }),
                        ),
                });
            return c.json(await getPaidRequestHoldQuote(c));
        });
    const response = await app.request(
        path,
        {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
        },
        env,
    );
    return response.json<number>();
}

const chat = (text: string, max_tokens: number) => ({
    messages: [{ role: "user", content: text }],
    max_tokens,
});

describe("Paid request hold quote", () => {
    it("keeps a short Kimi request at the floor and prices long input or large output separately", async () => {
        const kimi = "moonshotai/kimi-k3";
        expect(await quote(kimi, chat("Hello", 100))).toBe(0.5);
        const long = await quote(kimi, chat("x".repeat(900000), 100));
        expect(long).toBeGreaterThan(3);
        expect(await quote(kimi, chat("Hello", 128000))).toBeGreaterThan(1.9);
        expect(
            await quote(kimi, { input: "Hello", max_output_tokens: 100 }),
        ).toBe(0.5);
        expect(await quote(kimi, chat("Hello", 100), { byop: true })).toBe(0.5);
        expect(
            await quote(kimi, chat("x".repeat(900000), 100), { byop: true }),
        ).toBeGreaterThan(long);
    });
    it("handles ordinary Kimi 3.1 Pro text blocks and provider fallbacks without inflating small requests", async () => {
        const model = "moonshotai/kimi-k3.1-pro";
        const input = (text: string) => ({
            input: [{ role: "user", content: [{ type: "input_text", text }] }],
            max_output_tokens: 128,
        });
        expect(
            await quote(model, input("Hi"), { configuredFallbacks: true }),
        ).toBe(0.5);
        expect(
            await quote(model, input("x".repeat(900000)), {
                configuredFallbacks: true,
            }),
        ).toBeGreaterThan(1.5);
    });
    it("quotes opaque multimodal input at the context window and respects the catalog output limit", async () => {
        const model = "openai/gpt-5.3-codex";
        const def = getRegistryModelDefinition(model);
        const rates = getPriceDefinitionForModel(def);
        const request = {
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: {
                                url: "https://example.test/image.png",
                            },
                        },
                    ],
                },
            ],
            max_tokens: 1000000,
        };
        if (
            !def.contextLength ||
            !def.maxCompletionTokens ||
            !rates.completionTextTokens
        )
            throw new Error(
                "Expected a catalog output ceiling and token price",
            );
        const calculated =
            Math.ceil(
                (def.contextLength *
                    Math.max(
                        ...Object.entries(rates)
                            .filter(([key]) => key.startsWith("prompt"))
                            .map(([, v]) => v),
                    ) +
                    def.maxCompletionTokens * rates.completionTextTokens) *
                    100,
            ) / 100;
        expect(await quote(model, request)).toBe(calculated);
    });
    it("uses the highest known fallback price", async () => {
        const input = chat("hello", 128000);
        const cheap = "openai/gpt-5.4-nano";
        const dear = "moonshotai/kimi-k3";
        expect(await quote(cheap, input, { fallback: dear })).toBe(
            await quote(dear, input),
        );
        expect(await quote(cheap, input)).toBeLessThan(
            await quote(dear, input),
        );
    });
    it("reuses a duration- and resolution-specific video price and quotes flat 3D work", async () => {
        const model = "google/veo-3.1-fast";
        const input = { duration: 8, resolution: "1080p", audio: true };
        const price = quoteMediaRequest(
            model,
            getRegistryModelDefinition(model),
            ImageParamsSchema.parse({ model, ...input }),
        );
        if (price === undefined)
            throw new Error("Expected a fixed video quote");
        expect(price).toBeGreaterThan(0.5);
        expect(await quote(model, input, { media: true })).toBe(
            Math.ceil(price * 100) / 100,
        );
        expect(await quote("tripo3d/p2", {})).toBe(1.1);
    });
    it("reads the real raw speech request shape for character or duration-priced audio", async () => {
        expect(
            await quote(
                "elevenlabs/eleven-v3",
                { input: "a".repeat(10000) },
                { rawSpeech: true },
            ),
        ).toBe(0.8);
        expect(
            await quote(
                "elevenlabs/music-v2",
                { input: "instrumental", duration: 300 },
                { rawSpeech: true },
            ),
        ).toBe(0.75);
    });
    it("keeps known token charges in the quote for providers that add receipt-based charges", async () => {
        expect(
            await quote("google/gemini-4-carbon", chat("plan", 125000)),
        ).toBeGreaterThan(1);
        expect(
            await quote("perplexity/sonar", chat("find sources", 1000)),
        ).toBe(0.5);
    });
});
