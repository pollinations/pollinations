import type { GenerationModelEntry } from "../model-registry.ts";

/** Media with a native generation route that a text prompt alone can run. */
export function mediaPromptRoute(
    entry: Pick<GenerationModelEntry, "definition" | "supportedEndpoints">,
): string | undefined {
    if (!entry.definition.inputModalities?.includes("text")) return;
    if (entry.definition.requiresInstructions) return;
    switch (entry.definition.category) {
        case "image":
        case "video":
            if (entry.supportedEndpoints.includes("/image/{prompt}"))
                return "/image/";
            return;
        case "audio":
            if (entry.supportedEndpoints.includes("/audio/{text}"))
                return "/audio/";
            return;
        case "3d":
            return "/3d/";
    }
}
