import { perMillion } from "../../price-helpers";
import { GEMINI_OMNI_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "google/gemini-omni-1.2-flash";

export default {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "video",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vertex AI pricing verified 2026-11-05:
        // https://cloud.google.com/model-garden/pricing
        // Video output is priced per token: 1931, 5792, 8688 and 17376 tokens per
        // second at 360p, 720p, 1080p and 4k (with audio).
        cost: {
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            completionTextTokens: perMillion(9),
            completionVideoTokens: perMillion(12),
        },
        resolutions: ["720p", "360p", "1080p", "4k"],
        aspectRatios: GEMINI_OMNI_ASPECT_RATIOS,
        title: "Gemini Omni 1.2 Flash",
        description:
            "Create up to 15 seconds of video with synchronized sound at up to 4K, from text or opening and closing images.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
