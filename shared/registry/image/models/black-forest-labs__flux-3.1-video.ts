import { defineCostVariants } from "../../cost-variants";
import { FLUX31_VIDEO_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "black-forest-labs/flux-3.1-video";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Black Forest Labs",
        category: "video",
        addedDate: new Date("2026-12-09").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal launch rates per output second (2026-12-09, end date not
        // announced): $0.06 per unit, $0.065 with references; 1080p is 1.83
        // units per second. List is double. Charges use fal's reported units
        // at its live unit price, so update these quotes when fal's changes.
        cost: { completionVideoSeconds: 0.06 },
        ...defineCostVariants(
            {
                "1080p": { completionVideoSeconds: 0.11 },
                reference: { completionVideoSeconds: 0.065 },
                "1080p_reference": { completionVideoSeconds: 0.1192 },
            },
            ({ input }) => {
                const hd = input?.resolution === "1080p";
                if (input?.hasReferences)
                    return hd ? "1080p_reference" : "reference";
                return hd ? "1080p" : undefined;
            },
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
                reference: {
                    label: "720p with references",
                    description:
                        "Applies when the request includes reference images, videos or audio at 720p.",
                },
                "1080p_reference": {
                    label: "1080p with references",
                    description:
                        "Applies when the request includes reference images, videos or audio at 1080p.",
                },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "720p",
                        "1080p": "1080p",
                        reference: "720p",
                        "1080p_reference": "1080p",
                    },
                },
                {
                    key: "references",
                    label: "References",
                    values: {
                        "": "None",
                        "1080p": "None",
                        reference: "Included",
                        "1080p_reference": "Included",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        aspectRatios: FLUX31_VIDEO_ASPECT_RATIOS,
        title: "FLUX 3.1 Video",
        description:
            "Video up to twenty seconds long with sound, from text, an opening image, or up to eight reference images, videos and audio clips.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "reference_images",
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        frameConflicts: "all",
        minDuration: 5,
        maxDuration: 20,
        defaultDuration: 5,
    } satisfies ModelDefinition;
