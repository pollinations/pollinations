import { perMillion } from "../../price-helpers";
import { GPT_IMAGE_26_BILLING, GPT_IMAGE_26_GIF } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "openai/gpt-image-2.6-flare";

export default {
        aliases: [],
        provider: "openai",
        publisher: "OpenAI",
        category: "image",
        cacheVersion: "preserve-output-format-v1",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.6-flare
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        billing: GPT_IMAGE_26_BILLING,
        outputFormats: {
            png: { mode: "default", input_modalities: ["text", "image"] },
            webp: { mode: "selectable", input_modalities: ["text", "image"] },
            gif: GPT_IMAGE_26_GIF,
        },
        title: "GPT Image 2.6 Flare",
        description:
            "Quickly generate or edit an image while keeping details from your reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    } satisfies ModelDefinition;
