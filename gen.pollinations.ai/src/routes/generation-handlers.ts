import { usesAgentRunToken } from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import {
    type CreateChatCompletionRequest,
    type CreateChatCompletionResponse,
    CreateChatCompletionResponseSchema,
} from "@shared/schemas/openai.ts";
import { SafeSchema, type SafeValue } from "@shared/schemas/safety.ts";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { generateCommunityEmbeddings } from "@/embeddings/communityEndpoint.ts";
import {
    generateEmbeddings,
    getEmbeddingProviderModelId,
} from "@/embeddings/handler.ts";
import type { Env } from "@/env.ts";
import { handleImagePrompt } from "@/image/handler.ts";
import { applySafetyToInput, withSafetyHeaders } from "@/middleware/safety.ts";
import { handle3dPrompt } from "@/model3d/handler.ts";
import type { CreateEmbeddingRequestSchema } from "@/schemas/embeddings.ts";
import type { GenerateTextRequestQueryParams } from "@/schemas/text.ts";
import {
    handleChatCompletionLocal,
    handleSimpleTextLocal,
    handleTextContentLocal,
} from "@/text/handler.ts";
import { withModelFallbackResponse } from "../fallback.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { assertStreamContentType } from "../utils/upstream-response.ts";
import { textAttemptCost } from "../utils/wallet-hold.ts";

/**
 * What each text attempt sets aside, sized from the request as sent. The
 * entry check uses the same number, so it refuses before a shared run. An
 * agent's work is its own model calls, each set aside when it runs, so the
 * call to the agent itself holds nothing.
 */
export const textRequestCost = createMiddleware<Env>(async (c, next) => {
    const body =
        c.req.method === "POST"
            ? (c.req.valid("json" as never) as object)
            : {
                  ...(c.req.valid("query" as never) as object),
                  messages: [{ role: "user", content: c.req.param("prompt") }],
              };
    c.set("attemptCost", ({ definition, communityEndpoint }) =>
        communityEndpoint && usesAgentRunToken(communityEndpoint)
            ? 0
            : textAttemptCost(definition, body),
    );
    await next();
});

export const textBodyLimit = bodyLimit({
    maxSize: 32 * 1024 * 1024,
    onError: () => {
        throw new HTTPException(413, {
            message: "Request body exceeds the 32 MiB limit",
        });
    },
});

const JSON_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
/** Matches multipartBodyLimit: audio file inputs are documented up to 50 MB. */
const MULTIPART_LIMIT_BYTES = 52 * 1024 * 1024;

const jsonBodySizeLimit = bodyLimit({
    maxSize: JSON_BODY_LIMIT_BYTES,
    onError: () => {
        throw new HTTPException(413, {
            message: "Request body exceeds the 32 MiB limit",
        });
    },
});

const multipartSizeLimit = bodyLimit({
    maxSize: MULTIPART_LIMIT_BYTES,
    onError: () => {
        throw new HTTPException(413, {
            message: "Multipart request body exceeds the 52 MiB limit",
        });
    },
});

/**
 * Multipart uploads are fully buffered by `c.req.formData()` (resolveModel)
 * before any handler-level size validation runs, so the raw body needs a
 * pre-parse ceiling: without it a ~50 MB multipart body is parsed, copied,
 * and base64-re-encoded (4x-class amplification) before the first cap fires —
 * the same parse-before-check class the media service fixed for JSON uploads.
 *
 * Enforced through hono's bodyLimit: the declared content-length is checked
 * when present, and an undeclared body (fetch() with a FormData body, chunked
 * HTTP/1.1) is wrapped in a counting stream and rejected at the cap.
 * workerd's `formData()` reads the wrapped stream fine — pinned by a real
 * FormData parse through the gate in json-body-limit.test.ts and the
 * sonilo/assemblyai multipart fixtures. Audio file inputs are documented up
 * to 50 MB and image-edit sources are capped at 20 MiB each, so 52 MiB
 * covers every legitimate request.
 */
export const MULTIPART_BODY_LIMIT_BYTES = MULTIPART_LIMIT_BYTES;

export const multipartBodyLimit = createMiddleware(async (c, next) => {
    const contentType = c.req.header("content-type") || "";
    if (!/multipart/i.test(contentType)) {
        return next();
    }
    return multipartSizeLimit(c, next);
});

/**
 * Pre-parse ceiling for request bodies on the media generation routes
 * (audio/image/3D/E2B) and the pre-auth /register parse, the JSON-side
 * sibling of multipartBodyLimit: without it a large body is fully buffered
 * several times over (model extraction in resolveModel, the generation
 * cache's prepareGenerationRequest, validator("json"), coordinator
 * persistence, formData()) before any handler or schema cap runs,
 * deterministically killing the isolate. The text routes already enforce
 * the same 32 MiB ceiling via textBodyLimit.
 *
 * The parse sites read the body with json()/text()/formData(), which ignore
 * the declared content type — so the gate must not key on it either: a body
 * declared text/plain, or sent without a content-length declaration (fetch()
 * with a FormData body, chunked HTTP/1.1), reaches the same buffers and
 * would pass a declared-JSON-only gate untouched. Every body is therefore
 * enforced through hono's bodyLimit, which checks the declared length when
 * present and counts the streamed bytes when it is not; multipart bodies
 * take the larger 52 MiB ceiling so documented 50 MB audio uploads pass.
 */
export const jsonBodyLimit = createMiddleware<Env>(async (c, next) => {
    const contentType = c.req.header("content-type") || "";
    const gate = /multipart/i.test(contentType)
        ? multipartSizeLimit
        : jsonBodySizeLimit;
    return gate(c, next);
});

export const simpleAudioQuerySchema = z.object({
    voice: z.string().min(1).default("alloy").meta({
        description:
            "Voice preset or custom provider voice ID. Dialogue voices come from labels in the text.",
        example: "nova",
    }),
    response_format: z
        .enum(["mp3", "opus", "aac", "flac", "wav", "pcm"])
        .optional()
        .meta({
            description:
                "Audio output format. Defaults to mp3 except Gemini TTS (wav). Gemini TTS supports wav and raw 24 kHz pcm; other explicit formats are rejected. Grok TTS supports mp3, wav, and pcm; Fish Audio supports mp3 and pcm; CSM and Kokoro support mp3, opus, flac, wav, and pcm; Qwen TTS currently returns WAV regardless of this setting; `google/lyria-3.5`, `google/lyria-3-clip-preview`, ElevenLabs sound effects, and `sonilo/sonilo-1.1-sfx` support mp3 only.",
            example: "mp3",
        }),
    model: z.string().optional().meta({
        description:
            "Audio model for speech, dialogue, music, or sound-effect generation",
        example: "elevenlabs/eleven-v3",
    }),
    duration: z
        .string()
        .optional()
        .transform((v) => (v ? parseFloat(v) : undefined))
        .pipe(z.number().min(0.5).max(380).optional())
        .meta({
            description:
                "Output duration in seconds for music and sound effects. Each model lists its range as `min_duration` and `max_duration`, or `allowed_durations`, in `/audio/models`.",
            example: "30",
        }),
    seconds: z.coerce.number().min(0.5).max(380).optional().meta({
        description: "Alias for `duration`.",
        example: "30",
    }),
    steps: z.coerce.number().int().min(1).max(100).optional().meta({
        description:
            "Sampling steps (`stability-ai/stable-audio-3-medium` 1-100, `stability-ai/stable-audio-3` 4-8)",
        example: "8",
    }),
    negative_prompt: z.string().optional().meta({
        description: "Negative prompt for `stability-ai/stable-audio-3`",
        example: "distortion, vocals",
    }),
    instrumental: z
        .enum(["true", "false"])
        .default("false")
        .transform((v) => v === "true")
        .meta({
            description:
                "If true, guarantees instrumental output (`elevenlabs/music-v2` and `elevenlabs/music-v2.5` only)",
            example: "false",
        }),
    instructions: z.string().optional().meta({
        description:
            "Emotion/style instruction (Gemini TTS and `qwen/qwen-audio-3.0-tts-flash`)",
        example: "speak softly and warmly",
    }),
    loop: z
        .enum(["true", "false"])
        .optional()
        .transform((v) => (v === undefined ? undefined : v === "true"))
        .meta({
            description:
                "Loop the generated sound effect (ElevenLabs sound effects only)",
            example: "false",
        }),
    prompt_influence: z
        .string()
        .optional()
        .transform((v) => (v ? Number.parseFloat(v) : undefined))
        .pipe(z.number().min(0).max(1).optional())
        .meta({
            description:
                "How strictly to follow the prompt, 0-1 (ElevenLabs sound effects only)",
            example: "0.3",
        }),
    seed: z.coerce.number().int().min(-1).max(4294967295).optional().meta({
        description:
            "Seed passed to the model. Same seed + parameters return the same cached result while available.",
        example: "42",
    }),
    reference_video: z.url().optional().meta({
        description:
            "Public HTTP(S) URL of the video to create sound effects for (`sonilo/sonilo-1.1-sfx` only).",
        example:
            "https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b",
    }),
    key: z.string().optional().meta({
        description: "API key (alternative to Authorization header)",
    }),
    safe: SafeSchema,
});

export type SimpleAudioQuery = z.infer<typeof simpleAudioQuerySchema>;

export async function generateImageVideo(c: Context<Env>): Promise<Response> {
    const query = c.req.valid("query" as never) as { safe?: SafeValue };
    const prompt = await applySafetyToInput(
        c,
        c.req.param("prompt") || "",
        query.safe,
    );
    return withSafetyHeaders(c, await handleImagePrompt(c, prompt));
}

export async function generateModel3d(c: Context<Env>): Promise<Response> {
    const query = c.req.valid("query" as never) as { safe?: SafeValue };
    const prompt = await applySafetyToInput(
        c,
        c.req.param("prompt") || "",
        query.safe,
    );
    return withSafetyHeaders(c, await handle3dPrompt(c, prompt));
}

export async function generateEmbeddingsResponse(
    c: Context<Env>,
): Promise<Response> {
    const requestBody = c.req.valid("json" as never) as z.infer<
        typeof CreateEmbeddingRequestSchema
    >;
    return withModelFallbackResponse(
        c.var.model,
        (candidate) => {
            if (candidate.communityEndpoint) {
                return generateCommunityEmbeddings(
                    candidate.communityEndpoint,
                    requestBody,
                    candidate.id,
                    c.env.BETTER_AUTH_SECRET,
                );
            }
            return generateEmbeddings(
                c.env,
                {
                    ...requestBody,
                    model: getEmbeddingProviderModelId(candidate.id),
                },
                candidate.definition ?? c.var.model.definition,
                candidate.id,
            );
        },
        c.var.track?.attempts,
        (candidate) => requireModelAttemptAccess(c, candidate),
    );
}

export async function generateChatCompletion(
    c: Context<Env>,
): Promise<Response> {
    const requestBody = await applySafetyToInput(c, {
        ...(c.req.valid("json" as never) as CreateChatCompletionRequest),
        model: c.var.model.resolved,
    });

    const response = await handleChatCompletionLocal(c, requestBody);
    if (!response.ok) return response;

    assertStreamContentType(c, response, c.var.upstreamRequestUrl);

    let contentFilterHeaders = {};
    if (!c.var.track.streamRequested) {
        const responseText = await response.clone().text();
        try {
            const parsedResponse = CreateChatCompletionResponseSchema.parse(
                JSON.parse(responseText),
                { reportInput: true },
            );
            contentFilterHeaders =
                contentFilterResultsToHeaders(parsedResponse);
        } catch (parseError) {
            throw new UpstreamError(502, {
                message: `Upstream returned response that failed schema validation: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
                requestUrl: c.var.upstreamRequestUrl,
                responseBody: responseText,
                cause: parseError,
            });
        }
    }

    return withSafetyHeaders(
        c,
        new Response(response.body, {
            headers: {
                ...Object.fromEntries(response.headers),
                ...contentFilterHeaders,
            },
        }),
    );
}

export async function generateTextContent(c: Context<Env>): Promise<Response> {
    const requestBody = await applySafetyToInput(c, {
        ...(c.req.valid("json" as never) as CreateChatCompletionRequest),
        model: c.var.model.resolved,
    });
    const response = await handleTextContentLocal(c, requestBody);
    assertStreamContentType(c, response, c.var.upstreamRequestUrl);
    return withSafetyHeaders(c, response);
}

export async function generateSimpleText(c: Context<Env>): Promise<Response> {
    const query = c.req.valid(
        "query" as never,
    ) as GenerateTextRequestQueryParams;
    const { prompt: rawPrompt } = c.req.valid("param" as never) as {
        prompt: string;
    };
    const textInputs =
        typeof query.system === "string"
            ? [rawPrompt, query.system]
            : [rawPrompt];
    const [prompt, system] = await applySafetyToInput(
        c,
        textInputs,
        query.safe,
    );

    return withSafetyHeaders(
        c,
        await handleSimpleTextLocal(c, prompt, c.var.model.resolved, {
            ...query,
            system,
        }),
    );
}

export function contentFilterResultsToHeaders(
    response: CreateChatCompletionResponse,
): Record<string, string> {
    const promptFilters =
        response.prompt_filter_results?.[0]?.content_filter_results;
    const completionFilters = response.choices?.[0]?.content_filter_results;
    const headerMappings: Array<[string, unknown]> = [
        ["x-moderation-prompt-hate-severity", promptFilters?.hate?.severity],
        [
            "x-moderation-prompt-self-harm-severity",
            promptFilters?.self_harm?.severity,
        ],
        [
            "x-moderation-prompt-sexual-severity",
            promptFilters?.sexual?.severity,
        ],
        [
            "x-moderation-prompt-violence-severity",
            promptFilters?.violence?.severity,
        ],
        [
            "x-moderation-prompt-jailbreak-detected",
            promptFilters?.jailbreak?.detected,
        ],
        [
            "x-moderation-completion-hate-severity",
            completionFilters?.hate?.severity,
        ],
        [
            "x-moderation-completion-self-harm-severity",
            completionFilters?.self_harm?.severity,
        ],
        [
            "x-moderation-completion-sexual-severity",
            completionFilters?.sexual?.severity,
        ],
        [
            "x-moderation-completion-violence-severity",
            completionFilters?.violence?.severity,
        ],
        [
            "x-moderation-completion-protected-material-text-detected",
            completionFilters?.protected_material_text?.detected,
        ],
        [
            "x-moderation-completion-protected-material-code-detected",
            completionFilters?.protected_material_code?.detected,
        ],
    ];

    const headers: Record<string, string> = {};
    for (const [key, value] of headerMappings) {
        if (value) headers[key] = String(value);
    }
    return headers;
}
