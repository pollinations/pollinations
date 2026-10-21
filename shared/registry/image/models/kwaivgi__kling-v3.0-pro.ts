import { KLING_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "kwaivgi/kling-v3.0-pro";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.112,
            completionAudioSeconds: 0.056,
        },
        aspectRatios: KLING_ASPECT_RATIOS,
        resolutions: ["1080p"],
        title: "Kling 3.0 Pro",
        description:
            "1080p video from text or start and end frames with optional synchronized audio",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
