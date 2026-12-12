import { validator } from "@shared/middleware/validator.ts";
import { DEFAULT_3D_MODEL } from "@shared/registry/model3d.ts";
import {
    CreateDecisionRequestSchema,
    DEFAULT_DECISION_MODEL,
} from "@shared/schemas/decisions.ts";
import {
    CreateChatCompletionRequestSchema,
    CreateImageRequestSchema,
    CreateResponseRequestSchema,
} from "@shared/schemas/openai.ts";
import { SafeSchema } from "@shared/schemas/safety.ts";
import { Hono } from "hono";
import { every } from "hono/combine";
import { createFactory } from "hono/factory";
import { z } from "zod";
import type { Env } from "@/env.ts";
import { prepareGenerationRequest } from "@/middleware/generation-cache.ts";
import {
    audioExecutionCache,
    imageExecutionCache,
    model3dExecutionCache,
} from "@/middleware/media-cache.ts";
import { resolveModel } from "@/middleware/model.ts";
import { textExecutionCache } from "@/middleware/text-cache.ts";
import { track } from "@/middleware/track.ts";
import { model3dRequestCost } from "@/model3d/handler.ts";
import { CreateEmbeddingRequestSchema } from "@/schemas/embeddings.ts";
import {
    GenerateImageRequestQueryParamsSchema,
    GenerateVideoRequestQueryParamsSchema,
} from "@/schemas/image.ts";
import {
    Generate3dRequestBodySchema,
    Generate3dRequestQueryParamsSchema,
} from "@/schemas/model3d.ts";
import { GenerateTextRequestQueryParamsSchema } from "@/schemas/text.ts";
import { generateDecision } from "@/text/decisions/handler.ts";
import { generateCreateResponse } from "@/text/responses/handler.ts";
import { apiKeyBudgetReservation } from "@/utils/generation-access.ts";
import {
    handleStemSeparation,
    stemRequestCost,
} from "../audio/stem-separation.ts";
import { largeUploadGate } from "../middleware/upload-gate.ts";
import {
    handleSimpleAudio,
    handleSpeech,
    handleSpeechWithTimestamps,
    handleTranscription,
    handleVoiceChanger,
    handleVoiceIsolator,
} from "./audio.ts";
import {
    generateChatCompletion,
    generateEmbeddingsResponse,
    generateImageVideo,
    generateModel3d,
    generateSimpleText,
    generateTextContent,
    simpleAudioQuerySchema,
    textBodyLimit,
    textRequestCost,
} from "./generation-handlers.ts";
import {
    handleImageGeneration,
    mediaRequestPrice,
    prepareOpenAIImageEditReplay,
    prepareOpenAIImageGeneration,
} from "./images.ts";

const factory = createFactory<Env>();

const imageVideoHandlers = factory.createHandlers(
    track("generate.image"),
    imageExecutionCache,
    mediaRequestPrice,
    apiKeyBudgetReservation,
    generateImageVideo,
);

const model3dHandlers = factory.createHandlers(
    resolveModel("generate.image", { defaultModel: DEFAULT_3D_MODEL }),
    track("generate.image"),
    model3dExecutionCache,
    every(model3dRequestCost, apiKeyBudgetReservation),
    generateModel3d,
);

const decisionHandlers = factory.createHandlers(
    textBodyLimit,
    validator("json", CreateDecisionRequestSchema),
    resolveModel("generate.text", {
        defaultModel: DEFAULT_DECISION_MODEL,
        supportedEndpoint: "/alpha/decisions",
    }),
    track("generate.text"),
    textExecutionCache,
    textRequestCost,
    apiKeyBudgetReservation,
    generateDecision,
);

const imageUploadGate = largeUploadGate();

export const generationExecutorRoutes = new Hono<Env>();

generationExecutorRoutes.post(
    "/alpha/audio/stem-separation",
    resolveModel("generate.audio", {
        defaultModel: "elevenlabs/stem-separation",
        supportedEndpoint: "/alpha/audio/stem-separation",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    audioExecutionCache,
    every(stemRequestCost, apiKeyBudgetReservation),
    handleStemSeparation,
);

generationExecutorRoutes.post(
    "/v1/chat/completions",
    textBodyLimit,
    validator("json", CreateChatCompletionRequestSchema),
    resolveModel("generate.text", {
        supportedEndpoint: "/v1/chat/completions",
    }),
    track("generate.text"),
    textExecutionCache,
    textRequestCost,
    apiKeyBudgetReservation,
    generateChatCompletion,
);

generationExecutorRoutes.post("/alpha/decisions", ...decisionHandlers);
// TypeSafe's own path for the same decisions request.
generationExecutorRoutes.post("/v1/systemone", ...decisionHandlers);

generationExecutorRoutes.post(
    "/v1/responses",
    textBodyLimit,
    validator("json", CreateResponseRequestSchema),
    resolveModel("generate.text", {
        supportedEndpoint: "/v1/responses",
    }),
    track("generate.text"),
    textExecutionCache,
    textRequestCost,
    apiKeyBudgetReservation,
    generateCreateResponse,
);

generationExecutorRoutes.post(
    "/v1/embeddings",
    textBodyLimit,
    validator("json", CreateEmbeddingRequestSchema),
    resolveModel("generate.embedding"),
    track("generate.embedding"),
    prepareGenerationRequest,
    textExecutionCache,
    apiKeyBudgetReservation,
    generateEmbeddingsResponse,
);

generationExecutorRoutes.post(
    "/text",
    textBodyLimit,
    validator("json", CreateChatCompletionRequestSchema),
    resolveModel("generate.text"),
    track("generate.text"),
    textExecutionCache,
    textRequestCost,
    apiKeyBudgetReservation,
    generateTextContent,
);

generationExecutorRoutes.get(
    "/text/:prompt{[\\s\\S]+}",
    validator("param", z.object({ prompt: z.string().min(1) })),
    validator("query", GenerateTextRequestQueryParamsSchema),
    resolveModel("generate.text"),
    track("generate.text"),
    textExecutionCache,
    textRequestCost,
    apiKeyBudgetReservation,
    generateSimpleText,
);

generationExecutorRoutes.post(
    "/3d/:prompt{[\\s\\S]+}",
    validator("param", z.object({ prompt: z.string().min(1) })),
    validator(
        "query",
        z.object({ key: z.string().optional(), safe: SafeSchema }).strict(),
    ),
    validator("json", Generate3dRequestBodySchema),
    resolveModel("generate.image", { defaultModel: DEFAULT_3D_MODEL }),
    track("generate.image"),
    prepareGenerationRequest,
    model3dExecutionCache,
    every(model3dRequestCost, apiKeyBudgetReservation),
    generateModel3d,
);

generationExecutorRoutes.get(
    "/image/:prompt{[\\s\\S]+}",
    validator("param", z.object({ prompt: z.string().min(1) })),
    validator("query", GenerateImageRequestQueryParamsSchema),
    resolveModel("generate.image"),
    ...imageVideoHandlers,
);

generationExecutorRoutes.get(
    "/video/:prompt{[\\s\\S]+}",
    validator("param", z.object({ prompt: z.string().min(1) })),
    validator("query", GenerateVideoRequestQueryParamsSchema),
    resolveModel("generate.image", { defaultModel: "veo" }),
    ...imageVideoHandlers,
);

generationExecutorRoutes.get(
    "/3d/:prompt{[\\s\\S]+}",
    validator("param", z.object({ prompt: z.string().min(1) })),
    validator("query", Generate3dRequestQueryParamsSchema),
    ...model3dHandlers,
);

generationExecutorRoutes.get(
    "/audio/:text",
    validator("param", z.object({ text: z.string().min(1) })),
    validator("query", simpleAudioQuerySchema),
    resolveModel("generate.audio", {
        supportedEndpoint: "/audio/{text}",
    }),
    track("generate.audio"),
    audioExecutionCache,
    apiKeyBudgetReservation,
    handleSimpleAudio,
);

generationExecutorRoutes.post(
    "/v1/images/generations",
    validator("json", CreateImageRequestSchema),
    resolveModel("generate.image"),
    track("generate.image"),
    imageUploadGate,
    prepareOpenAIImageGeneration,
    prepareGenerationRequest,
    imageExecutionCache,
    mediaRequestPrice,
    apiKeyBudgetReservation,
    handleImageGeneration,
);

generationExecutorRoutes.post(
    "/v1/images/edits",
    resolveModel("generate.image", { defaultModel: "openai/gpt-image-1-mini" }),
    track("generate.image"),
    imageUploadGate,
    prepareOpenAIImageEditReplay,
    prepareGenerationRequest,
    imageExecutionCache,
    mediaRequestPrice,
    apiKeyBudgetReservation,
    handleImageGeneration,
);

generationExecutorRoutes.post(
    "/v1/audio/voice-changer",
    resolveModel("generate.audio", {
        defaultModel: "elevenlabs/eleven-multilingual-sts-v2",
        supportedEndpoint: "/v1/audio/voice-changer",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    audioExecutionCache,
    apiKeyBudgetReservation,
    handleVoiceChanger,
);

generationExecutorRoutes.post(
    "/v1/audio/voice-isolator",
    resolveModel("generate.audio", {
        defaultModel: "elevenlabs/voice-isolator",
        supportedEndpoint: "/v1/audio/voice-isolator",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    audioExecutionCache,
    apiKeyBudgetReservation,
    handleVoiceIsolator,
);

generationExecutorRoutes.post(
    "/v1/audio/speech",
    resolveModel("generate.audio", {
        supportedEndpoint: "/v1/audio/speech",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    audioExecutionCache,
    apiKeyBudgetReservation,
    handleSpeech,
);

generationExecutorRoutes.post(
    "/v1/audio/speech/with-timestamps",
    resolveModel("generate.audio", {
        defaultModel: "elevenlabs",
        supportedEndpoint: "/v1/audio/speech/with-timestamps",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    textExecutionCache,
    apiKeyBudgetReservation,
    handleSpeechWithTimestamps,
);

generationExecutorRoutes.post(
    "/v1/audio/transcriptions",
    resolveModel("generate.audio", {
        defaultModel: "whisper-large-v3",
        supportedEndpoint: "/v1/audio/transcriptions",
    }),
    track("generate.audio"),
    prepareGenerationRequest,
    textExecutionCache,
    apiKeyBudgetReservation,
    handleTranscription,
);
