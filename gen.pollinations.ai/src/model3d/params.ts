import { MODEL3D_SERVICES } from "@shared/registry/model3d.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { z } from "zod";
import { Model3dResolution, SandflowEffort } from "../schemas/model3d.ts";

const VALID_3D_MODELS = [
    ...Object.keys(MODEL3D_SERVICES),
    ...Object.values(MODEL3D_SERVICES).flatMap((service) => service.aliases),
] as const;

export const Model3dParamsSchema = z
    .object({
        model: z.enum(VALID_3D_MODELS as unknown as [string, ...string[]]),
        effort: SandflowEffort,
        resolution: Model3dResolution.optional(),
        image: z
            .union([z.array(z.string()), z.string(), z.null(), z.undefined()])
            .transform((value?: string[] | string | null) => {
                if (!value) return [];
                if (Array.isArray(value)) return value;
                // Keep commas inside URLs, matching the public query schema.
                const urls = value.includes("|")
                    ? value.split("|")
                    : value.split(/,(?=\s*https?:\/\/)/);
                return urls.map((url) => url.trim()).filter(Boolean);
            })
            .catch([]),
        // Not passed to either provider unless it natively supports seeds (see
        // rodinModel.ts/trellis2Model.ts) — still accepted here so it becomes
        // part of the media-cache key, letting callers force a fresh generation
        // for the same prompt by varying the seed.
        seed: z.coerce.number().int().optional().catch(undefined),
        safe: z
            .union([z.string(), z.boolean()])
            .transform((value) => {
                if (typeof value === "boolean") return value;
                return value?.toString()?.toLowerCase?.() === "true";
            })
            .catch(false),
    })
    .transform((params, ctx) => {
        const services: Record<string, ModelDefinition> = MODEL3D_SERVICES;
        const definition =
            services[params.model] ??
            Object.values(services).find((service) =>
                service.aliases.includes(params.model),
            );
        const resolutions = definition?.resolutions;
        const resolution =
            params.resolution ??
            Model3dResolution.parse(resolutions?.[0] ?? "low");
        if (
            (resolutions && !resolutions.includes(resolution)) ||
            (!resolutions && resolution === "ultra")
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["resolution"],
                message: `Unsupported resolution for ${params.model}: ${resolution}`,
            });
            return z.NEVER;
        }
        return { ...params, resolution };
    });

export type Model3dParams = z.infer<typeof Model3dParamsSchema>;
