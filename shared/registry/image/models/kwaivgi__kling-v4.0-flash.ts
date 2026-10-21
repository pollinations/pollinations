import { KLING_FLASH_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "kwaivgi/kling-v4.0-flash";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-11-21").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal.ai kling-video/v4/flash published rate (2026-11-21).
        // Flat $0.094/s at 720p; native audio is included in base rate.
        cost: {
            completionVideoSeconds: 0.094,
        },
        aspectRatios: KLING_FLASH_ASPECT_RATIOS,
        resolutions: ["720p"],
        title: "Kling 4.0 Flash",
        description:
            "Fast 720p video from text or a starting image with synchronized native audio.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 20,
        defaultDuration: 5,
    } satisfies ModelDefinition;
