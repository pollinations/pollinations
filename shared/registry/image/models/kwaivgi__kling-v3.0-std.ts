import { KLING_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "kwaivgi/kling-v3.0-std";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-09-19").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal.ai kling-video/v3/standard direct published rates (2026-09-22).
        // No OpenRouter credit fee: fal is the only route (#15176 review
        // found OpenRouter applies a 5-second billing minimum and returns
        // 1080p for a requested 720p, so it is not a compatible fallback).
        // Base is $0.084/s silent; audio adds $0.042/s ($0.126/s with audio).
        cost: {
            completionVideoSeconds: 0.084, // per sec at 720p
            completionAudioSeconds: 0.042, // per sec when audio is enabled
        },
        aspectRatios: KLING_ASPECT_RATIOS,
        resolutions: ["720p"],
        title: "Kling 3.0 Standard",
        description:
            "Guide a 720p clip with opening and closing images and add synchronized sound.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
