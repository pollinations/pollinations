import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "microsoft/mai-image-2.7-flash";

export default {
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "image",
        addedDate: new Date("2026-11-17").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 12,
        // Azure rates as listed by the Azure provider on OpenRouter and Vercel, checked 2026-11-17.
        cost: {
            promptTextTokens: perMillion(1.75),
            promptImageTokens: perMillion(2.5),
            completionImageTokens: perMillion(10),
        },
        title: "MAI Image 2.7 Flash",
        description:
            "Quickly try changes to an image using a description and up to five reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Azure MAI edits accept 1 to 5 `image` parts.
    } satisfies ModelDefinition;
