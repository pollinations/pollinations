import type { AudioModelName } from "./audio";
import type { ImageModelName } from "./image";
import type { Model3dName } from "./model3d";

// Internal rules for inputs that depend on the task or other files. Keep this
// module browser-safe so Play does not need to bundle the service registry.
type MediaInputs = {
    duration?: "input" | "prompt" | "auto-with-video";
    maxReferenceSeconds?: number;
    requiresImage?: boolean;
    /** An attached image is the whole input; the model drops the text. */
    imageReplacesPrompt?: boolean;
};

export const MEDIA_INPUTS = {
    "alibaba/wan-2.7": { maxReferenceSeconds: 10 },
    "bytedance/seedance-2.0": { duration: "auto-with-video" },
    "bytedance/seedance-2.5": { duration: "auto-with-video" },
    "prunaai/p-video-2-pro-replace": { duration: "input" },
    "prunaai/p-video-2-pro-lipsync": { duration: "input" },
    "prunaai/p-video-upscale": { duration: "input" },
    "google/lyria-3.5": { duration: "prompt" },
    "sonilo/sonilo-1.1-sfx": { duration: "input" },
    "prunaai/p-image-edit": { requiresImage: true },
    "sandflow/dust-v1-9b": { imageReplacesPrompt: true },
    "sandflow/sand3d-instant-v1": { imageReplacesPrompt: true },
} as const satisfies Partial<
    Record<AudioModelName | ImageModelName | Model3dName, MediaInputs>
>;

const rules = new Map<string, MediaInputs>(Object.entries(MEDIA_INPUTS));

export function mediaInputs(id: string) {
    return rules.get(id);
}
