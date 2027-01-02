import { UpstreamError } from "@shared/error.ts";
import type { ImageParams } from "../params.ts";
import { closestAspectRatio } from "./aspectRatio.ts";

// Values of our aspectRatio parameter that xAI image generation accepts. Grok
// Imagine Image 2.0 also accepts 21:9 (xAI image generation docs, November 2026
// release notes).
export const GROK_IMAGE_ASPECT_RATIOS = [
    "1:1",
    "3:4",
    "4:3",
    "9:16",
    "16:9",
] as const;
export const GROK_IMAGE_2_ASPECT_RATIOS = [
    ...GROK_IMAGE_ASPECT_RATIOS,
    "21:9",
] as const;

export function resolveGrokImageAspectRatio(
    safeParams: ImageParams,
    supportedRatios: readonly string[] = GROK_IMAGE_ASPECT_RATIOS,
): string | undefined {
    if (safeParams.dimensionsExplicit) {
        return closestAspectRatio(safeParams.width, safeParams.height);
    }
    const explicit = safeParams.aspectRatio;
    // "adaptive" follows the reference image, whose size is already in
    // width/height for edits.
    if (!explicit || explicit === "adaptive") {
        return closestAspectRatio(safeParams.width, safeParams.height);
    }
    if (!supportedRatios.includes(explicit)) {
        throw UpstreamError.fromProvider(400, {
            message: `${safeParams.model} does not support aspectRatio ${explicit}. Supported: ${supportedRatios.join(", ")}.`,
        });
    }
    return explicit;
}
