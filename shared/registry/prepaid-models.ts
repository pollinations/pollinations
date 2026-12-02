import type { ImageModelName } from "./image.ts";

// These primary adapters return exactly one billable image. The gateway
// reserves that image's registry price and runs only the primary adapter.
export const PREPAID_IMAGE_MODELS = [
    "black-forest-labs/flux.1-schnell",
    "tongyi-mai/z-image-turbo",
    "stability-ai/stable-image-core",
    "stability-ai/stable-diffusion-3.5-large",
] as const satisfies readonly ImageModelName[];

export function isPrepaidImageModel(id: string): boolean {
    return PREPAID_IMAGE_MODELS.some((model) => model === id);
}
