import type { ModelDefinition } from "../../registry";

export const id = "x-ai/grok-imagine-video";

export default {
        aliases: ["grok-imagine-video", "grok-video-pro"],
        provider: "replicate",
        publisher: "xAI",
        category: "video",
        addedDate: new Date("2026-03-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptImageTokens: 0, // included in output-video price
            completionVideoSeconds: 0.07, // per reported output second at 720p
        },
        resolutions: ["720p"],
        title: "Grok Video Pro",
        description:
            "Turn a prompt or starting image into a 720p video up to fifteen seconds long.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 1,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
