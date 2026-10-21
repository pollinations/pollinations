import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "black-forest-labs/flux-3-max";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Black Forest Labs",
        category: "video",
        addedDate: new Date("2026-10-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal list rates per output second, effective 2026-12-08 UTC.
        cost: { completionVideoSeconds: 0.17 },
        ...defineCostVariants(
            {
                "1080p": { completionVideoSeconds: 0.29 },
            },
            matchResolution("1080p"),
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "720p", "1080p": "1080p" },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        // The fal adapter also snaps width/height to 2:1, but callers cannot request it.
        aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
        title: "FLUX 3 Max",
        description:
            "Create a video up to twenty seconds long with optional sound and control over its opening and closing images.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 5,
        maxDuration: 20,
        defaultDuration: 5,
    } satisfies ModelDefinition;
