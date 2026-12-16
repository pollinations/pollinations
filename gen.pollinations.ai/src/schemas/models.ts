import { FREE_MODEL_LIMITS } from "@shared/registry/free-model-limits.ts";
import { ModelCapabilitySchema } from "@shared/registry/model-info.ts";
import { MODEL_CATEGORIES } from "@shared/registry/registry.ts";
import { z } from "zod";

export const splitList = (value: string) =>
    value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

export const ModelListQueryParamsSchema = z.object({
    reliability: z.enum(["reliable", "all"]).optional().meta({
        description:
            "Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official models and private models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and private visibility still apply. Exact-ID calls and fallback routing are unaffected.",
    }),
    source: z.enum(["official", "community"]).optional().meta({
        description:
            "Filter by source. Omit for both official and community models.",
    }),
    community: z.enum(["true", "false", "1", "0"]).optional().meta({
        description:
            "Legacy source filter: `true`/`1` for community, `false`/`0` for official.",
    }),
    query: z.string().optional().meta({
        description:
            "Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match.",
    }),
    category: z.enum(MODEL_CATEGORIES).optional().meta({
        description: "Filter by model category.",
    }),
    type: z.enum(MODEL_CATEGORIES).optional().meta({
        description: "Alias for `category`.",
    }),
    capabilities: z
        .string()
        .optional()
        .refine(
            (value) =>
                splitList(value ?? "").every(
                    (item) => ModelCapabilitySchema.safeParse(item).success,
                ),
            { message: "Unknown capability" },
        )
        .meta({
            description: `Comma-separated capabilities (${ModelCapabilitySchema.options.join(", ")}). A model must have all of them.`,
        }),
    agent: z.enum(["true", "false", "1", "0"]).optional().meta({
        description:
            "`true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both.",
    }),
    free: z
        .enum(["true", "false", "1", "0"])
        .optional()
        .meta({
            description: `\`true\`/\`1\` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. ${FREE_MODEL_LIMITS} \`false\`/\`0\` returns the rest. Prices can change before a request is made.`,
        }),
    min_success_rate: z.coerce.number().min(0).max(100).optional().meta({
        description:
            "Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official models and private models are unaffected.",
    }),
    limit: z.coerce.number().int().min(1).max(500).optional().meta({
        description:
            "Return at most this many models (1-500), after every other filter and in catalog order.",
    }),
});

export type ModelListQueryParams = z.infer<typeof ModelListQueryParamsSchema>;

// Reuse the query enum for header validation and OpenAPI documentation.
export const ModelListHeadersSchema = z.object({
    "pollinations-model-source": ModelListQueryParamsSchema.shape.source,
    "pollinations-model-reliability":
        ModelListQueryParamsSchema.shape.reliability,
});
export type ModelListHeaders = z.infer<typeof ModelListHeadersSchema>;
