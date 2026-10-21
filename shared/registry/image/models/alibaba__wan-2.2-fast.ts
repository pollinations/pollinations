import type { ModelDefinition } from "../../registry";

export const id = "alibaba/wan-2.2-fast";

export default {
        aliases: ["wan2.2", "wan-2.2", "wan-fast"],
        provider: "fal",
        publisher: "Alibaba",
        category: "video",
        addedDate: new Date("2026-03-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Fal wan-2.2-turbo, locked to 480p. Silent, fixed ~5s clip billed
        // flat ($0.01/s x 5s = $0.05). Primary moved off Replicate, which
        // returned 4xx on ~48% of requests (31 req, 15 errors_4xx,
        // 2026-10-21 /models/status); Replicate stays as a fallback-only route.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.01, // per sec (480p, silent)
        },
        resolutions: ["480p"],
        title: "Wan 2.2",
        description:
            "Draft a five-second silent clip using text or images for the opening and closing frames.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "end_frame"],
        minDuration: 5,
        maxDuration: 5,
        defaultDuration: 5,
    } satisfies ModelDefinition;
