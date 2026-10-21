import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "x-ai/grok-imagine-video-1.5";

export default {
        aliases: ["grok-imagine-video-1.5"],
        provider: "xai",
        publisher: "xAI",
        category: "video",
        addedDate: new Date("2026-08-03").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // xAI direct API rates; a 1 s 480p probe cost $0.08 (2026-10-24).
            promptImageTokens: 0.01, // per start-frame image
            completionVideoSeconds: 0.14, // per sec at 720p
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.08,
                },
                "1080p": {
                    completionVideoSeconds: 0.25,
                },
            },
            matchResolution("480p", "1080p"),
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "480p": "480p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p", "1080p"],
        title: "Grok Imagine Video 1.5",
        description:
            "Animate an opening image or describe a scene to create video with synchronized sound.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 1,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
