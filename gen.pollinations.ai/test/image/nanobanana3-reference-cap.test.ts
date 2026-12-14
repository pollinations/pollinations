import { IMAGE_SERVICES } from "@shared/registry/image/index.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";

// Issue 162: google/gemini-nano-banana-3 shipped without maxReferenceImages —
// the only image-input model in the registry with no reference-count gate, so
// the schema accepted an unbounded image[] (each entry fanning out a 20 MiB
// server-side fetch and a ~27 MiB base64 inline before the single provider
// request — the shared-isolate OOM shape of issues 67/160 at unbounded N).
// Every sibling in the Google image family declares the provider's 14-image
// limit; this pins the new model to the same convention.

describe("nano-banana-3 reference image cap", () => {
    it("declares maxReferenceImages like every other image-input model", () => {
        const definition = IMAGE_SERVICES[
            "google/gemini-nano-banana-3"
        ] as ModelDefinition;
        expect(definition.maxReferenceImages).toBe(14);
    });

    it("rejects more reference images than the cap before any fetch", () => {
        const images = Array.from(
            { length: 15 },
            (_, i) => `https://example.com/${i}.png`,
        );
        const ok = ImageParamsSchema.safeParse({
            model: "google/gemini-nano-banana-3",
            image: images.slice(0, 14),
        });
        expect(ok.success).toBe(true);

        const bad = ImageParamsSchema.safeParse({
            model: "google/gemini-nano-banana-3",
            image: images,
        });
        expect(bad.success).toBe(false);
        expect(bad.error?.issues[0]).toMatchObject({
            path: ["image"],
            message: expect.stringContaining("at most 14 reference"),
        });
    });
});
