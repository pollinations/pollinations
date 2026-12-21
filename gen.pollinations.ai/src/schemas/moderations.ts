import { z } from "zod";

export const DEFAULT_MODERATION_MODEL = "qwen-safety";

const text = z.string().min(1);
export const CreateModerationRequestSchema = z
    .strictObject({
        model: z.string().min(1).default(DEFAULT_MODERATION_MODEL),
        input: z
            .union([text, z.array(text).min(1).max(32)])
            .meta({ example: "Hello world" }),
    })
    .meta({ $id: "CreateModerationRequest" });

export const ModerationCategory = z.enum([
    "harassment",
    "harassment/threatening",
    "hate",
    "hate/threatening",
    "self-harm",
    "self-harm/instructions",
    "self-harm/intent",
    "sexual",
    "sexual/minors",
    "violence",
    "violence/graphic",
    "illicit",
    "illicit/violent",
]);

export const CreateModerationResponseSchema = z
    .object({
        id: z.string(),
        model: z.string(),
        results: z.array(
            z.object({
                flagged: z.boolean(),
                categories: z.record(ModerationCategory, z.boolean()),
                category_scores: z.record(ModerationCategory, z.number()),
                category_applied_input_types: z.record(
                    ModerationCategory,
                    z.array(z.literal("text")),
                ),
            }),
        ),
    })
    .meta({ $id: "CreateModerationResponse" });

export type CreateModerationRequest = z.infer<
    typeof CreateModerationRequestSchema
>;
