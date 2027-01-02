import { DEFAULT_EMBEDDING_MODEL } from "@shared/registry/embeddings.ts";
import { z } from "zod";
import { MAX_EMBEDDING_BATCH_SIZE } from "@/embeddings/limits.ts";

// --- Request schemas ---

const TextContentPartSchema = z.object({
    type: z.literal("text"),
    text: z.string().min(1),
});

const ImageUrlContentPartSchema = z.object({
    type: z.literal("image_url"),
    image_url: z.object({
        url: z.string().meta({
            description: "Image URL or base64 data URI",
            example: "https://example.com/image.jpg",
        }),
    }),
});

const AudioContentPartSchema = z.object({
    type: z.literal("input_audio"),
    input_audio: z.object({
        data: z
            .string()
            .meta({ description: "Base64-encoded audio data. Max 180s." }),
        // The MIME type is built as `audio/${format}`. An unknown subtype made
        // Vertex fail with a 500 instead of a caller error, so accept only the
        // audio containers the embeddings route handles.
        format: z
            .enum([
                "mp3",
                "mpeg",
                "wav",
                "x-wav",
                "aiff",
                "aac",
                "ogg",
                "oga",
                "flac",
                "mp4",
                "m4a",
                "webm",
                "opus",
            ])
            .meta({
                description:
                    "Audio container of `data`: mp3, mpeg, wav, x-wav, aiff, aac, ogg, oga, flac, mp4, m4a, webm, or opus",
                example: "mp3",
            }),
    }),
});

const VideoUrlContentPartSchema = z.object({
    type: z.literal("video_url"),
    video_url: z.object({
        url: z.string().meta({
            description:
                "Video URL or base64 data URI. Supports mp4 and mpeg. Max 120s.",
            example: "https://example.com/video.mp4",
        }),
        mime_type: z.string().optional().meta({
            description:
                "Video MIME type (auto-detected if omitted). Supported: video/mp4, video/mpeg.",
            example: "video/mp4",
        }),
    }),
});

export const ContentPartSchema = z.union([
    TextContentPartSchema,
    ImageUrlContentPartSchema,
    AudioContentPartSchema,
    VideoUrlContentPartSchema,
]);

export const CreateEmbeddingRequestSchema = z
    .object({
        model: z.string().min(1).default(DEFAULT_EMBEDDING_MODEL).meta({
            description: "Embedding model to use",
            example: "google/gemini-embedding-2",
        }),
        input: z
            .union([
                z.string().min(1),
                z.array(z.string().min(1)).min(1).max(MAX_EMBEDDING_BATCH_SIZE),
                ContentPartSchema,
                z.array(ContentPartSchema).min(1),
            ])
            .meta({
                description: `Input text or content parts to embed. Supports strings, arrays of strings (max ${MAX_EMBEDDING_BATCH_SIZE} inputs), or multimodal content parts (text, image_url, input_audio, video_url). Gemini supports every listed modality; Cohere Embed 4 and Embed 5 Fast and Pro support text and one image per input.`,
                example: "Hello world",
            }),
        dimensions: z.number().int().min(128).max(4096).optional().meta({
            description:
                "Output embedding dimensions (128-4096). Model-specific limits apply; Cohere Embed 4 supports 256, 512, 1024, or 1536; Embed 5 Fast and Pro support 256, 512, 768, 1024, 1536, or 2048.",
            example: 768,
        }),
        task_type: z
            .enum([
                "SEMANTIC_SIMILARITY",
                "CLASSIFICATION",
                "CLUSTERING",
                "RETRIEVAL_DOCUMENT",
                "RETRIEVAL_QUERY",
                "CODE_RETRIEVAL_QUERY",
                "QUESTION_ANSWERING",
                "FACT_VERIFICATION",
            ])
            .optional()
            .meta({
                description:
                    "Gemini text-specific task hint, converted to the model's recommended prompt instruction",
                example: "RETRIEVAL_QUERY",
            }),
        input_type: z.enum(["query", "document"]).optional().meta({
            description:
                "Cohere-specific input role for retrieval. Use document when indexing and query when searching.",
            example: "query",
        }),
        encoding_format: z.enum(["float", "base64"]).default("float").meta({
            description:
                "Output encoding for the embedding vector. `base64` packs Float32 little-endian like OpenAI.",
            example: "float",
        }),
    })
    .meta({ $id: "CreateEmbeddingRequest" });

// --- Response schemas ---

const EmbeddingObjectSchema = z.object({
    object: z.literal("embedding"),
    embedding: z.union([z.array(z.number()), z.string()]).meta({
        description:
            "Embedding vector: an array of floats, or base64-encoded Float32 (little-endian) when `encoding_format=base64`.",
    }),
    index: z.number().int().meta({
        description: "Index of the embedding in the list",
    }),
});

const EmbeddingUsageSchema = z.object({
    prompt_tokens: z.number().int(),
    total_tokens: z.number().int(),
});

export const CreateEmbeddingResponseSchema = z
    .object({
        object: z.literal("list"),
        data: z.array(EmbeddingObjectSchema),
        model: z.string(),
        usage: EmbeddingUsageSchema,
    })
    .meta({ $id: "CreateEmbeddingResponse" });
