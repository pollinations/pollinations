import { SafeSchema } from "@shared/schemas/safety.ts";
import { z } from "zod";

// Anthropic Messages API request and response shapes. Objects pass unknown
// fields through: Claude Code sends new fields with each release, and a field
// this endpoint does not use must never fail the request.

const CacheControlSchema = z
    .object({ type: z.literal("ephemeral") })
    .passthrough()
    .optional();

const TextBlockSchema = z
    .object({
        type: z.literal("text"),
        text: z.string(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ImageBlockSchema = z
    .object({
        type: z.literal("image"),
        source: z.union([
            z.object({
                type: z.literal("base64"),
                media_type: z.string(),
                data: z.string(),
            }),
            z.object({ type: z.literal("url"), url: z.string() }),
        ]),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const DocumentBlockSchema = z
    .object({
        type: z.literal("document"),
        source: z.discriminatedUnion("type", [
            z.object({
                type: z.literal("base64"),
                media_type: z.string(),
                data: z.string(),
            }),
            z.object({ type: z.literal("text"), data: z.string() }),
            // Chat has no equivalent; translation rejects them by name.
            z.object({ type: z.enum(["url", "content", "file"]) }),
        ]),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ToolUseBlockSchema = z
    .object({
        type: z.literal("tool_use"),
        id: z.string(),
        name: z.string(),
        input: z.unknown(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

// Tool search's result names the deferred tools it loads.
const ToolReferenceBlockSchema = z
    .object({ type: z.literal("tool_reference"), tool_name: z.string() })
    .passthrough();

const ToolResultBlockSchema = z
    .object({
        type: z.literal("tool_result"),
        tool_use_id: z.string(),
        content: z
            .union([
                z.string(),
                z.array(
                    z.discriminatedUnion("type", [
                        TextBlockSchema,
                        ImageBlockSchema,
                        DocumentBlockSchema,
                        ToolReferenceBlockSchema,
                    ]),
                ),
            ])
            .optional(),
        is_error: z.boolean().optional(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ThinkingBlockSchema = z
    .object({
        type: z.literal("thinking"),
        thinking: z.string(),
        signature: z.string().optional(),
    })
    .passthrough();

const RedactedThinkingBlockSchema = z
    .object({ type: z.literal("redacted_thinking"), data: z.string() })
    .passthrough();

const ToolSchema = z
    .object({
        // Absent or "custom" for client tools; anything else is a server tool.
        type: z.string().optional(),
        name: z.string(),
        description: z.string().optional(),
        input_schema: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough();

// Mid-conversation tool changes: a `system` entry adds a deferred tool by
// name or a new tool by definition, or removes a tool.
const ToolNameSchema = z
    .object({ type: z.literal("tool_reference"), name: z.string() })
    .passthrough();

const ToolAdditionBlockSchema = z
    .object({
        type: z.literal("tool_addition"),
        tool: z.discriminatedUnion("type", [
            ToolNameSchema,
            z
                .object({
                    type: z.literal("tool_definition"),
                    definition: ToolSchema,
                })
                .passthrough(),
        ]),
    })
    .passthrough();

const ToolRemovalBlockSchema = z
    .object({ type: z.literal("tool_removal"), tool: ToolNameSchema })
    .passthrough();

export const MessagesContentBlockSchema = z.discriminatedUnion("type", [
    TextBlockSchema,
    ImageBlockSchema,
    DocumentBlockSchema,
    ToolUseBlockSchema,
    ToolResultBlockSchema,
    ThinkingBlockSchema,
    RedactedThinkingBlockSchema,
    ToolReferenceBlockSchema,
    ToolAdditionBlockSchema,
    ToolRemovalBlockSchema,
]);

export type MessagesContentBlock = z.infer<typeof MessagesContentBlockSchema>;

const MessageSchema = z
    .object({
        // Claude Code appends `system` entries mid-conversation.
        role: z.enum(["user", "assistant", "system"]),
        content: z.union([z.string(), z.array(MessagesContentBlockSchema)]),
    })
    .passthrough();

export const CreateMessageRequestSchema = z
    .object({
        model: z.string().min(1).meta({
            description:
                "Pollinations text model. Models that support this endpoint list `/v1/messages` in `supported_endpoints`.",
        }),
        max_tokens: z
            .number()
            .int()
            .min(1)
            .describe(
                "Maximum generated tokens, including reasoning for reasoning models. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by thinking effort. An answer that reaches the limit returns stop_reason max_tokens, even with no text, and is billed from reported usage, including reasoning tokens. Increase the limit or reduce thinking effort.",
            ),
        messages: z.array(MessageSchema).min(1),
        system: z.union([z.string(), z.array(TextBlockSchema)]).optional(),
        stream: z.boolean().optional(),
        stop_sequences: z
            .array(z.string())
            .max(4)
            .optional()
            .describe("Custom text sequences that stop generation (up to 4)."),
        temperature: z.number().optional(),
        top_p: z.number().optional(),
        safe: SafeSchema.optional(),
        tools: z.array(ToolSchema).optional(),
        tool_choice: z
            .object({
                type: z.enum(["auto", "any", "tool", "none"]),
                name: z.string().optional(),
                disable_parallel_tool_use: z.boolean().optional(),
            })
            .superRefine((choice, context) => {
                if (choice.type === "tool" && !choice.name) {
                    context.addIssue({
                        code: "custom",
                        path: ["name"],
                        message:
                            'tool_choice.name is required when type is "tool"',
                    });
                }
            })
            .optional(),
        thinking: z
            .object({
                // Anthropic adds thinking types over time (for example
                // "between_tools" on Claude Sonnet 5.5); a fixed list would
                // turn those requests into 400s until we catch up.
                type: z.string(),
                budget_tokens: z.number().int().min(1024).optional(),
            })
            .passthrough()
            .superRefine((thinking, ctx) => {
                // Anthropic requires a budget whenever thinking is enabled;
                // without one the translator silently falls back to "low".
                if (
                    thinking.type === "enabled" &&
                    thinking.budget_tokens === undefined
                ) {
                    ctx.addIssue({
                        code: "custom",
                        path: ["budget_tokens"],
                        message:
                            "budget_tokens is required when thinking.type is enabled",
                    });
                }
            })
            .optional(),
        output_config: z
            .object({
                // Kept as a plain string for the same reason as thinking.type:
                // Anthropic adds effort levels over time and unknown values
                // fall through gracefully instead of failing the request.
                effort: z.string().optional(),
                format: z
                    .object({
                        type: z.string(),
                        schema: z.unknown().optional(),
                    })
                    .passthrough()
                    .refine(
                        ({ type, schema }) =>
                            type !== "json_schema" ||
                            z.record(z.string(), z.unknown()).safeParse(schema)
                                .success,
                        {
                            path: ["schema"],
                            message:
                                "schema must be an object when format.type is json_schema",
                        },
                    )
                    .nullish(),
            })
            .passthrough()
            .optional(),
    })
    .passthrough()
    .meta({ $id: "CreateMessageRequest" });

export type CreateMessageRequest = z.infer<typeof CreateMessageRequestSchema>;

export const MessagesUsageSchema = z.object({
    input_tokens: z.number().int(),
    output_tokens: z.number().int(),
    cache_read_input_tokens: z.number().int(),
    cache_creation_input_tokens: z.number().int(),
});

export type MessagesUsage = z.infer<typeof MessagesUsageSchema>;

export const CreateMessageResponseSchema = z
    .object({
        id: z.string(),
        type: z.literal("message"),
        role: z.literal("assistant"),
        model: z.string(),
        content: z.array(
            z.discriminatedUnion("type", [
                TextBlockSchema,
                ToolUseBlockSchema,
                ThinkingBlockSchema,
                RedactedThinkingBlockSchema,
            ]),
        ),
        stop_reason: z.string().nullable(),
        stop_sequence: z.string().nullable(),
        usage: MessagesUsageSchema,
    })
    .meta({ $id: "CreateMessageResponse" });

export type CreateMessageResponse = z.infer<typeof CreateMessageResponseSchema>;

export const MessagesErrorSchema = z
    .object({
        type: z.literal("error"),
        error: z.object({ type: z.string(), message: z.string() }),
    })
    .meta({ $id: "MessagesError" });
