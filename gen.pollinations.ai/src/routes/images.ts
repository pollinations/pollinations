/**
 * OpenAI-compatible image generation and editing route handlers.
 * POST /v1/images/generations — generate images from text prompts
 * POST /v1/images/edits — edit images with text prompts + source images
 */

import { StringDecoder } from "node:string_decoder";
import { UpstreamError } from "@shared/error.ts";
import { HOTSHOT_XL_MODEL, IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    FALLBACK_TARGET_HEADER,
    type OpenAIImageUsage,
    PROVIDER_BILLING_HEADERS,
    parseUsageHeaders,
    usageToOpenAIImageUsage,
} from "@shared/registry/usage-headers.ts";
import {
    type CreateImageEditRequest,
    CreateImageEditRequestSchema,
    type CreateImageRequest,
} from "@shared/schemas/openai.ts";
import { normalizeSafeValue, type SafeValue } from "@shared/schemas/safety.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "@/env.ts";
import {
    generateImageOrVideoResponse,
    parseImageParams,
} from "@/image/handler.ts";
import { minimaxHoldPrice } from "@/image/models/minimaxH3Model.ts";
import { type MediaMeasurements, quoteMediaRequest } from "@/image/quote.ts";
import { totalMediaDuration } from "@/image/utils/mediaDuration.ts";
import { normalizedJsonBody } from "@/middleware/generation-cache.ts";
import { applySafetyToInput, withSafetyHeaders } from "@/middleware/safety.ts";
import { IMAGE_DIMENSIONS_HEADER, MAX_SEED } from "@/schemas/image.ts";
import { inlineImageIdentity } from "@/userImage.ts";

/** The most reference images any image model takes in one edit. */
export const MAX_EDIT_IMAGES = Math.max(
    ...Object.values(IMAGE_SERVICES)
        .filter((definition) => definition.category === "image")
        .map(
            (definition: ModelDefinition) => definition.maxReferenceImages ?? 1,
        ),
);

// --- Helpers ---

const QUALITY_MAP: Record<string, string> = { standard: "medium", hd: "high" };
const PASSTHROUGH_PARAMS = [
    "safe",
    "transparent",
    "guidance_scale",
    "duration",
    "audio",
    "output_format",
    "frame_count",
    "frame_duration_ms",
    "background",
] as const;
const CACHE_PARAMS = [
    "image",
    "transparent",
    "guidance_scale",
    "reasoning",
    "duration",
    "fps",
    "resolution",
    "aspectRatio",
    "audio",
    "output_format",
    "frame_count",
    "frame_duration_ms",
    "background",
] as const;

function imageResponse(
    data: { url?: string; b64_json?: string; media_type?: string },
    prompt: string,
    usage: OpenAIImageUsage,
) {
    return {
        created: Math.floor(Date.now() / 1000),
        data: [{ ...data, revised_prompt: prompt }],
        usage,
    };
}

function responseImageUsage(
    c: Context<Env>,
    response: Response,
): OpenAIImageUsage {
    const usage = parseUsageHeaders(response.headers);
    // Objects cached before usage metadata was introduced have no model
    // header. The route already resolved the model before the cache lookup.
    const modelUsed =
        response.headers.get("x-model-used") ?? c.var.model.resolved;
    c.header("x-model-used", modelUsed);

    for (const [name, value] of Object.entries(
        buildUsageHeaders(modelUsed, usage),
    )) {
        c.header(name, value);
    }
    // Tracking reads this off the final response, and these routes replace the
    // generated response with JSON — so without carrying it over, a rescue on
    // /v1/images/* records fallback_used = false.
    const fallbackTarget = response.headers.get(FALLBACK_TARGET_HEADER);
    if (fallbackTarget) c.header(FALLBACK_TARGET_HEADER, fallbackTarget);
    // Some providers report a charge instead of token counts. Preserve the
    // receipt when wrapping the media response in OpenAI-compatible JSON.
    for (const name of Object.values(PROVIDER_BILLING_HEADERS)) {
        const value = response.headers.get(name);
        if (value !== null) c.header(name, value);
    }
    return usageToOpenAIImageUsage(usage);
}

/** Resolve OpenAI params to Pollinations equivalents. */
function resolveParams(opts: {
    size?: string;
    quality?: string;
    seed?: number | null;
}): {
    width?: number;
    height?: number;
    quality: string;
    seed?: number;
} {
    // Width/height are only emitted when the caller actually passed `size`.
    // Leaving them undefined lets the image-param schema fill model-specific
    // defaults AND preserves the dimensionsExplicit signal seedream-4 needs.
    const sizeDims = opts.size
        ? opts.size.split(/x/i).map((s) => Number.parseInt(s, 10))
        : undefined;
    const width = sizeDims?.[0];
    const height = sizeDims?.[1];
    return {
        ...(Number.isInteger(width) ? { width } : {}),
        ...(Number.isInteger(height) ? { height } : {}),
        quality: QUALITY_MAP[opts.quality || ""] || opts.quality || "medium",
        // Keep the caller's seed in the cache identity, but leave a missing
        // one out: the execution picks a random seed after the cache lookup so
        // identical seed-less requests join one generation.
        ...(typeof opts.seed === "number" ? { seed: opts.seed } : {}),
    };
}

/** Collect passthrough params from request body. */
function collectPassthrough(
    body: Record<string, unknown>,
    ...extraKeys: string[]
): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const key of [...PASSTHROUGH_PARAMS, ...extraKeys]) {
        if (body[key] !== undefined) result[key] = body[key];
    }
    return result;
}

/**
 * A stored upload or an inline data URI counts by its content, so the same
 * image shares one cache entry however and by whom it was sent.
 */
function inputIdentity(c: Context<Env>, url: string) {
    return c.var.storedInputs?.get(url) ?? inlineImageIdentity(url) ?? url;
}

/** Parse edits input from multipart or JSON. */
async function parseEditInput(c: Context): Promise<{
    prompt: string;
    imageUrls: string[];
    size?: string;
    quality?: string;
    seed?: number;
    safe?: SafeValue;
    response_format: "url" | "b64_json";
    extra: Record<string, unknown>;
}> {
    const contentType = c.req.header("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
        // Media has already stored the uploaded files; their fields hold URLs.
        const formData = c.get("formData");
        if (!formData)
            throw new UpstreamError(400, {
                message: "Invalid multipart form data",
            });
        const prompt = formData.get("prompt");
        if (typeof prompt !== "string" || !prompt)
            throw new UpstreamError(400, {
                message: "Missing required field: prompt",
            });

        const imageUrls = [
            ...formData.getAll("image"),
            ...formData.getAll("image[]"),
        ].filter((entry) => typeof entry === "string");
        if (!imageUrls.length)
            throw new UpstreamError(400, {
                message: "Missing required field: image",
            });

        const format =
            CreateImageEditRequestSchema.shape.response_format.safeParse(
                formData.get("response_format") ?? undefined,
            );
        if (!format.success)
            throw new UpstreamError(400, {
                message: 'response_format must be "url" or "b64_json"',
            });

        const count = CreateImageEditRequestSchema.shape.n.safeParse(
            formData.has("n") ? Number(formData.get("n")) : undefined,
        );
        if (!count.success)
            throw new UpstreamError(400, {
                message:
                    "n must be 1; generating multiple images is not supported",
            });

        const seedField = formData.get("seed");
        const seed = CreateImageEditRequestSchema.shape.seed.safeParse(
            seedField == null || seedField === ""
                ? undefined
                : Number(seedField),
        );
        if (!seed.success)
            throw new UpstreamError(400, {
                message: `seed must be an integer between -1 and ${MAX_SEED}`,
            });

        const size = CreateImageEditRequestSchema.shape.size.safeParse(
            (formData.get("size") as string) || undefined,
        );
        if (!size.success)
            throw new UpstreamError(400, {
                message: size.error.issues.map((i) => i.message).join(", "),
            });

        const safeField = formData.get("safe");
        if (safeField !== null && typeof safeField !== "string")
            throw new UpstreamError(400, {
                message: "safe must be a string",
            });

        return {
            prompt,
            imageUrls,
            size: size.data,
            quality: (formData.get("quality") as string) || undefined,
            seed: seed.data ?? undefined,
            safe: safeField,
            response_format: format.data,
            extra: collectPassthrough(
                Object.fromEntries(formData.entries()),
                "resolution",
            ),
        };
    }

    // JSON body. Any other content type also lands here, with the default model.
    const body = (await c.req.json().catch(() => {
        throw new UpstreamError(400, {
            message: "Send a JSON or multipart/form-data body",
        });
    })) as CreateImageEditRequest & Record<string, unknown>;
    const parsed = CreateImageEditRequestSchema.safeParse(body);
    if (!parsed.success)
        throw new UpstreamError(400, {
            // Name the field: a missing `image` is only "Invalid input" on its own.
            message: parsed.error.issues
                .map((i) =>
                    i.path.length
                        ? `${i.path.join(".")}: ${i.message}`
                        : i.message,
                )
                .join(", "),
        });

    const imageUrls =
        typeof parsed.data.image === "string"
            ? [parsed.data.image]
            : parsed.data.image.map((i) => i.image_url);
    if (!imageUrls.length)
        throw new UpstreamError(400, {
            message: "Missing required field: image",
        });

    return {
        prompt: parsed.data.prompt,
        imageUrls,
        size: parsed.data.size,
        quality: parsed.data.quality,
        seed: body.seed as number | undefined,
        safe: body.safe as SafeValue,
        response_format: parsed.data.response_format,
        extra: collectPassthrough(body, "resolution"),
    };
}

// --- Exported handlers ---

type EditInput = Omit<
    Awaited<ReturnType<typeof parseEditInput>>,
    "response_format"
>;

/**
 * Build the JSON edits body the coordinator replays. Every entry point
 * (native edits, Chat, Responses) hashes this same normalized body, so
 * identical edits share one cache key and one generation.
 */
export async function prepareImageEditRequest(
    c: Context<Env>,
    { imageUrls, extra, ...input }: EditInput,
) {
    const body = {
        ...extra,
        ...input,
        model: c.var.model.requested,
        quality: input.quality || "medium",
        safe: normalizeSafeValue(input.safe),
        // The executor replays the prompt admission already checked.
        prompt: c.var.generationExecution
            ? input.prompt
            : await applySafetyToInput(c, input.prompt, input.safe),
        image: imageUrls.map((image_url) => ({ image_url })),
    };
    // Replay the JSON edits contract even when the caller uploaded multipart files.
    // Leave random seed selection to execution so retries without a seed still join.
    c.set("generationRequestBody", JSON.stringify(body));
    c.set(
        "generationCacheBody",
        normalizedJsonBody(
            JSON.stringify({
                ...body,
                image: body.image.map(({ image_url }) => ({
                    image_url: inputIdentity(c, image_url),
                })),
            }),
        ),
    );
    c.set("generationRequestContentType", "application/json");
    return body;
}

/** Normalize edit inputs once per request; only file-producing inputs identify the cache. */
export const prepareOpenAIImageEdit = createMiddleware<Env>(async (c, next) => {
    const { response_format, ...input } = await parseEditInput(c);
    const body = await prepareImageEditRequest(c, input);
    c.req.addValidatedData("json", {
        ...body,
        image: input.imageUrls,
        response_format,
    });
    await next();
});

/** Parse the normalized, already-safe edit body replayed by the coordinator. */
export const prepareOpenAIImageEditReplay = createMiddleware<Env>(
    async (c, next) => {
        const { imageUrls, extra, response_format, ...input } =
            await parseEditInput(c);
        c.req.addValidatedData("json", {
            ...extra,
            ...input,
            model: c.var.model.requested,
            image: imageUrls,
            response_format,
        });
        await next();
    },
);

/**
 * Prices an image or video request from its options (duration, resolution,
 * sound, references) and the length of its source clips. Each model of a
 * caller's list is priced on its own definition. Runs before the entry check
 * and again in the durable execution, which sets each attempt's price aside.
 */
export const mediaRequestPrice = createMiddleware<Env>(async (c, next) => {
    const params = (model: typeof c.var.model) => {
        const json =
            c.req.method === "POST"
                ? (c.req.valid("json" as never) as Record<string, unknown>)
                : undefined;
        return parseImageParams(
            c,
            json ? { ...json, ...resolveParams(json) } : {},
            model,
        );
    };
    let measured: MediaMeasurements = c.var.mediaMeasurements ?? {};
    if (
        !c.var.mediaMeasurements &&
        c.var.model.definition.category === "video" &&
        !c.var.model.communityEndpoint
    ) {
        try {
            const parsed = params(c.var.model);
            const { reference_videos, reference_audios } = parsed;
            const [video, speech, falPrice] = await Promise.all([
                totalMediaDuration(reference_videos, "video"),
                c.var.model.definition.billedSecondsFollowSpeech
                    ? totalMediaDuration(reference_audios, "audio")
                    : undefined,
                minimaxHoldPrice(parsed.model, parsed, c.env.FAL_KEY).catch(
                    () => undefined,
                ),
            ]);
            measured = { video, speech, falPrice };
            c.set("mediaMeasurements", measured);
        } catch {
            // Invalid options are reported below, by the generator.
        }
    }
    // The entry check and each attempt's hold use the same price, a
    // community fallback's too.
    c.set("attemptCost", ({ id, definition, communityEndpoint }) => {
        if (!definition) return undefined;
        try {
            return quoteMediaRequest(
                id,
                definition,
                params({
                    ...c.var.model,
                    resolved: id,
                    definition,
                    communityEndpoint,
                }),
                id === c.var.model.resolved
                    ? measured
                    : { ...measured, falPrice: undefined },
            );
        } catch {
            // Invalid options are the generator's to report, as before;
            // the check then uses the model's average.
            return undefined;
        }
    });
    await next();
});

/** Normalize the generation body and hash the parts that shape the file. */
export const prepareOpenAIImageGeneration = createMiddleware<Env>(
    async (c, next) => {
        const body = c.req.valid("json" as never) as CreateImageRequest &
            Record<string, unknown>;

        if (c.var.model.resolved === HOTSHOT_XL_MODEL) {
            if (body.stream === true || body.aspect_ratio !== undefined) {
                throw new UpstreamError(400, {
                    message:
                        "Hotshot-XL does not support streaming or aspect_ratio.",
                });
            }
            // Use the model's fixed size when the client omits the schema's
            // generic 1024x1024 default. Keep explicitly requested sizes.
            if ((await c.req.json<CreateImageRequest>()).size === undefined) {
                body.size = "auto";
            }
        }

        // OpenAI-style aspect_ratio is an optional convenience when no custom
        // size was specified. Explicit non-default size remains authoritative.
        const aspectSizes: Record<string, string> = {
            "16:9": "1536x864",
            "9:16": "864x1536",
            "1:1": "1024x1024",
            "4:3": "1152x864",
            "3:4": "864x1152",
            "3:2": "1536x1024",
            "2:3": "1024x1536",
        };
        const model = c.var.model.resolved;
        const ratio = body.aspect_ratio;
        const ratioSize =
            (model === "openai/gpt-image-2.6-flare" ||
                (model === "openai/gpt-image-2.6-sunburst" &&
                    body.output_format === "gif")) &&
            typeof ratio === "string" &&
            body.size === "1024x1024"
                ? aspectSizes[ratio]
                : undefined;
        // The generation handler resolves size again after the cache middleware,
        // so persist the effective size instead of only changing this local copy.
        if (ratioSize) body.size = ratioSize;
        const resolved = resolveParams(body);
        // The executor replays the prompt admission already checked.
        const safePrompt = c.var.generationExecution
            ? body.prompt
            : await applySafetyToInput(c, body.prompt, body.safe as SafeValue);
        Object.assign(body, resolved, {
            model: c.var.model.requested,
            prompt: safePrompt,
        });
        // The executor already runs under its caller's cache identity.
        if (c.var.generationExecution) return next();
        c.set("generationRequestBody", JSON.stringify(body));
        // Only the prompt, the model and the generation parameters change the
        // bytes. Response formatting and caller metadata are left out so they
        // do not split one image across several cache entries.
        c.set(
            "generationCacheBody",
            normalizedJsonBody(
                JSON.stringify({
                    prompt: safePrompt,
                    model: c.var.model.requested.includes(",")
                        ? c.var.model.requested
                        : c.var.model.resolved,
                    ...resolved,
                    ...collectPassthrough(body, ...CACHE_PARAMS),
                    image:
                        typeof body.image === "string"
                            ? inputIdentity(c, body.image)
                            : body.image?.map((url) => inputIdentity(c, url)),
                }),
            ),
        );

        await next();
    },
);

/** Convert the cached binary media response to the OpenAI Images shape. */
export const formatOpenAIImageResponse = createMiddleware<Env>(
    async (c, next) => {
        await next();
        const response = c.res;
        if (!response.ok) return;

        const mediaType = response.headers.get("content-type") || undefined;
        if (
            !mediaType?.startsWith("image/") &&
            !mediaType?.startsWith("video/")
        ) {
            return;
        }

        // Tracking reads image usage from headers; it must not clone the
        // JSON built below, which carries the whole output.
        c.var.track?.overrideResponseTracking(new Response(null, response));
        const body = c.req.valid("json" as never) as CreateImageRequest;
        const mediaLink = response.headers.get("Link");
        if (mediaLink) c.header("Link", mediaLink);
        const dimensions = response.headers.get(IMAGE_DIMENSIONS_HEADER);
        if (dimensions) c.header(IMAGE_DIMENSIONS_HEADER, dimensions);
        const usage = responseImageUsage(c, response);

        if (body.response_format === "url") {
            // Media emits one enclosure link for the stored file.
            const url = mediaLink?.match(/^<([^>]+)>; rel="enclosure"$/)?.[1];
            if (!url) throw new Error("Generated media was not stored");
            await response.body?.pipeTo(new WritableStream());
            c.res = withSafetyHeaders(
                c,
                c.json(
                    imageResponse(
                        {
                            url,
                            media_type: mediaType,
                        },
                        body.prompt,
                        usage,
                    ),
                ),
            );
            return;
        }

        // Stream the base64 between the JSON around it, so a large image or
        // video is never held in memory whole. b64_json is the first field
        // after the numeric `created`, so its first match is the split point.
        const json = JSON.stringify(
            imageResponse(
                // Base64 bytes carry no Content-Type, so declare the type
                // for every media type; without it the SDK falls back to
                // image/png and mislabels JPEG output.
                { b64_json: "", media_type: mediaType },
                body.prompt,
                usage,
            ),
        );
        const split = json.indexOf('"b64_json":"') + '"b64_json":"'.length;
        const base64 = new StringDecoder("base64");
        const encoder = new TextEncoder();
        const stream = response.body?.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode(json.slice(0, split)));
                },
                transform(chunk, controller) {
                    controller.enqueue(encoder.encode(base64.write(chunk)));
                },
                flush(controller) {
                    controller.enqueue(
                        encoder.encode(base64.end() + json.slice(split)),
                    );
                },
            }),
        );
        c.res = withSafetyHeaders(
            c,
            c.body(stream ?? json, 200, {
                "Content-Type": "application/json",
            }),
        );
    },
);

export async function handleImageGeneration(c: Context<Env>) {
    const body = c.req.valid("json" as never) as CreateImageRequest &
        Record<string, unknown>;
    const model = c.var.model.resolved;
    const resolved = resolveParams(body);

    const response = await generateImageOrVideoResponse(c, body.prompt, {
        ...body,
        ...resolved,
        // A seed-less request still needs a random seed for the provider, but
        // only after the cache lookup: the identity above stays stable so a
        // retry shares the first generation instead of billing a second one.
        ...(resolved.seed === undefined
            ? { seed: Math.floor(Math.random() * MAX_SEED) }
            : {}),
        ...collectPassthrough(body, "image"),
        model,
    });
    return withSafetyHeaders(c, response);
}
