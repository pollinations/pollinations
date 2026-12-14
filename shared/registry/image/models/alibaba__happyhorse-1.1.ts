import type { ModelDefinition } from "../../registry";

export const id = "alibaba/happyhorse-1.1";

export default {
    aliases: ["happyhorse", "happy-horse-1.1", "happyhorse-1.1"],
    provider: "openrouter",
    publisher: "Alibaba",
    category: "video",
    addedDate: new Date("2026-07-18").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        completionVideoSeconds: 0.0988 * 1.055, // per sec at 720p
    },
    resolutions: ["720p"],
    title: "HappyHorse 1.1",
    description:
        "Turn a description or opening image into a 720p clip up to fifteen seconds long.",
    inputModalities: ["text", "image"],
    outputModalities: ["video"],
    videoCapabilities: ["start_frame"],
    minDuration: 3,
    maxDuration: 15,
    defaultDuration: 5,
    // OpenRouter bills at least 5 seconds per clip.
    minBilledSeconds: 5,
    selectableAspectRatios: [
        "16:9",
        "9:16",
        "1:1",
        "4:3",
        "3:4",
        "21:9",
        "9:21",
    ],
} satisfies ModelDefinition;
