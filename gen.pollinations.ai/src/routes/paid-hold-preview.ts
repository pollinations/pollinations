import { localPaidHoldsEnabled } from "@shared/billing/text-limits.ts";
import { validator } from "@shared/middleware/validator.ts";
import { DEFAULT_3D_MODEL } from "@shared/registry/model3d.ts";
import {
    CreateChatCompletionRequestSchema,
    CreateImageRequestSchema,
    CreateResponseRequestSchema,
} from "@shared/schemas/openai.ts";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "@/env.ts";
import { auth } from "@/middleware/auth.ts";
import { balance } from "@/middleware/balance.ts";
import { resolveModel } from "@/middleware/model.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import {
    GenerateImageRequestQueryParamsSchema,
    GenerateVideoRequestQueryParamsSchema,
} from "@/schemas/image.ts";
import { Generate3dRequestQueryParamsSchema } from "../schemas/model3d.ts";
import { getPaidRequestHoldQuote } from "../utils/paid-request-hold.ts";
import {
    simpleAudioQuerySchema,
    textBodyLimit,
} from "./generation-handlers.ts";
import { mediaRequestPrice, normalizeOpenAIImageSize } from "./images.ts";

async function preview(c: Context<Env>) {
    c.var.auth.requireModelAccess();
    const paidPollenHold = await getPaidRequestHoldQuote(c);
    return c.json({ paidPollenHold }, 200, {
        "Cache-Control": "private, no-store",
    });
}

// Quote-only URLs never reach cache, generation, accounting, or a provider.
export const paidHoldPreviews = new Hono<Env>()
    .use(async (c, next) =>
        localPaidHoldsEnabled(c.env) ? next() : c.notFound(),
    )
    .use(edgeRateLimit, auth(), balance)
    .use(async (c, next) => {
        c.var.auth.requireUser();
        return next();
    })
    .post(
        "/v1/chat/completions",
        textBodyLimit,
        validator("json", CreateChatCompletionRequestSchema),
        resolveModel("generate.text", {
            supportedEndpoint: "/v1/chat/completions",
        }),
        preview,
    )
    .post(
        "/v1/responses",
        textBodyLimit,
        validator("json", CreateResponseRequestSchema),
        resolveModel("generate.text", { supportedEndpoint: "/v1/responses" }),
        preview,
    )
    .post(
        "/v1/images/generations",
        textBodyLimit,
        validator("json", CreateImageRequestSchema),
        resolveModel("generate.image"),
        async (c, next) => {
            await normalizeOpenAIImageSize(c);
            return next();
        },
        mediaRequestPrice,
        preview,
    )
    .post(
        "/v1/audio/speech",
        textBodyLimit,
        resolveModel("generate.audio", {
            supportedEndpoint: "/v1/audio/speech",
        }),
        preview,
    )
    .get(
        "/image/:prompt{[\\s\\S]+}",
        validator("query", GenerateImageRequestQueryParamsSchema),
        resolveModel("generate.image"),
        mediaRequestPrice,
        preview,
    )
    .get(
        "/video/:prompt{[\\s\\S]+}",
        validator("query", GenerateVideoRequestQueryParamsSchema),
        resolveModel("generate.image", { defaultModel: "google/veo-3.1-fast" }),
        mediaRequestPrice,
        preview,
    )
    .get(
        "/audio/:text",
        validator("param", z.object({ text: z.string().min(1) })),
        validator("query", simpleAudioQuerySchema),
        resolveModel("generate.audio", { supportedEndpoint: "/audio/{text}" }),
        preview,
    )
    .get(
        "/3d/:prompt{[\\s\\S]+}",
        validator("query", Generate3dRequestQueryParamsSchema),
        resolveModel("generate.image", { defaultModel: DEFAULT_3D_MODEL }),
        preview,
    )
    .all("*", (c) => c.notFound());
