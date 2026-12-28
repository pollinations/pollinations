import {
    DEFAULT_3D_MODEL,
    MODEL3D_SERVICES,
} from "@shared/registry/model3d.ts";
import { SafeSchema } from "@shared/schemas/safety.ts";
import { z } from "zod";

export const SandflowEffort = z.enum(["low", "high", "max"]).optional().meta({
    description:
        "Paid Sandflow generation effort. Defaults to low for Instant and high for Object. Higher effort may increase cost and duration.",
});

export const Model3dResolution = z.enum(["low", "medium", "high", "ultra"]);

const VALID_3D_MODELS = [
    ...Object.keys(MODEL3D_SERVICES),
    ...Object.values(MODEL3D_SERVICES).flatMap((service) => service.aliases),
] as const;

export const Generate3dRequestQueryParamsSchema = z.object({
    model: z
        .preprocess(
            (val) => (val === "" ? undefined : val),
            z
                .enum(VALID_3D_MODELS as unknown as [string, ...string[]])
                .optional()
                .default(DEFAULT_3D_MODEL),
        )
        .meta({
            description:
                "Model to use. See /3d/models for the full list and per-model input requirements.",
        }),
    effort: SandflowEffort,
    resolution: Model3dResolution.optional().meta({
        description:
            "Output resolution tier. See /3d/models for supported values and the default (first listed resolution). Trellis 2 defaults to low.",
    }),
    image: z
        .string()
        .transform((value: string) => {
            if (!value) return undefined;
            // Keep commas inside URLs, matching the image and video schemas.
            const urls = value.includes("|")
                ? value.split("|")
                : value.split(/,(?=\s*https?:\/\/)/);
            return urls.map((url) => url.trim()).filter(Boolean);
        })
        .optional()
        .refine(
            (urls) =>
                !urls || urls.every((url) => !url || /^https?:\/\//i.test(url)),
            {
                message:
                    "Invalid image URL. Put image= param last in your URL, or URL-encode it.",
            },
        )
        .meta({
            description:
                "Reference image URL(s) for image-to-3D generation. Separate multiple URLs with `|` or `,`. Required for image-only models (e.g. `microsoft/trellis-2`, `nvidia/asset-harvester`).",
        }),
    seed: z.coerce.number().int().optional().meta({
        description:
            "Seed for varied generations. Passed through to models that support it; otherwise only affects the media-cache key, so a new seed forces a fresh generation for the same prompt/image.",
    }),
    safe: SafeSchema,
});

export const Generate3dRequestBodySchema = z
    .object({
        model: z
            .enum(VALID_3D_MODELS as unknown as [string, ...string[]])
            .optional()
            .default(DEFAULT_3D_MODEL)
            .meta({
                description:
                    "Model to use for 3D generation. See /3d/models for the full list and per-model input requirements.",
            }),
        image: z
            .union([z.string(), z.array(z.string())])
            .optional()
            .refine(
                (value) => {
                    if (value === undefined) return true;
                    const urls = Array.isArray(value) ? value : [value];
                    return urls.every((url) => /^https?:\/\//i.test(url));
                },
                { message: "Invalid image URL." },
            )
            .transform((value) => {
                if (value === undefined || Array.isArray(value)) return value;
                return [value];
            })
            .meta({
                description:
                    "Reference image URL or array of URLs for image-to-3D generation, optionally guided by the path prompt on supported models. A string is treated as one complete URL.",
            }),
        effort: SandflowEffort,
        resolution: Model3dResolution.optional().meta({
            description:
                "Output resolution tier. See /3d/models for supported values and the default (first listed resolution). Trellis 2 defaults to low.",
        }),
        seed: z.number().int().optional().meta({
            description:
                "Seed for varied generations. Passed to models that support it.",
        }),
    })
    .strict();
