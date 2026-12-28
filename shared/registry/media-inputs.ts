import type { AudioModelName } from "./audio";
import type { ImageModelName } from "./image";
import type { Model3dName } from "./model3d";

// Internal rules for inputs that depend on the task or other files. Keep this
// module browser-safe so Play does not need to bundle the service registry.
type MediaInputs = {
    duration?: "input" | "prompt" | "auto-with-video";
    maxReferenceSeconds?: number;
    /** Longest output with both a start and an end frame. */
    maxFramePairSeconds?: number;
    requiresImage?: boolean;
    /** The prompt once an image is attached. Unset means still required. */
    promptWithImage?: "optional" | "unused";
};

export const MEDIA_INPUTS = {
    "alibaba/wan-2.7": { maxReferenceSeconds: 10 },
    "google/gemini-omni-1.2-flash": { maxFramePairSeconds: 10 },
    "bytedance/seedance-2.0": { duration: "auto-with-video" },
    "bytedance/seedance-2.0-mini": { duration: "auto-with-video" },
    "bytedance/seedance-2.0-fast": { duration: "auto-with-video" },
    "bytedance/seedance-2.5": { duration: "auto-with-video" },
    "bytedance/seedance-2.5-flash": { duration: "auto-with-video" },
    "bytedance/seedance-2.6": { duration: "auto-with-video" },
    "bytedance/seedance-2.6-flash": { duration: "auto-with-video" },
    "prunaai/p-video-2-pro-replace": { duration: "input" },
    "prunaai/p-video-edit": { duration: "input" },
    "prunaai/p-video-2-pro-lipsync": { duration: "input" },
    "elevenlabs/eleven-lipsync-v1": { duration: "input" },
    "prunaai/p-video-upscale": { duration: "input" },
    "google/lyria-3.5": { duration: "prompt" },
    "sonilo/sonilo-1.1-sfx": { duration: "input" },
    "prunaai/p-image-edit": { requiresImage: true },
    "sandflow/dust-v1-9b": { promptWithImage: "unused" },
    "sandflow/sand3d-instant-v1": { promptWithImage: "unused" },
    "sandflow/sand3d-object-v1": { promptWithImage: "optional" },
    "hyper3d/rodin-2.5": { promptWithImage: "optional" },
} as const satisfies Partial<
    Record<AudioModelName | ImageModelName | Model3dName, MediaInputs>
>;

const rules = new Map<string, MediaInputs>(Object.entries(MEDIA_INPUTS));

export function mediaInputs(id: string) {
    return rules.get(id);
}
