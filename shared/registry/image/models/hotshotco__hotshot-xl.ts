import { HOTSHOT_XL_GPU_SECOND_COST, HOTSHOT_XL_SIDE_LENGTH } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "hotshotco/hotshot-xl";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Hotshot",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        flatRate: false,
        cost: {},
        billing: {
            adjustments: [
                {
                    id: "replicate.hotshot_xl.gpu_seconds.v1",
                    description: "Replicate GPU processing time",
                    kind: "image",
                    unit: "GPU second",
                    unitCost: HOTSHOT_XL_GPU_SECOND_COST,
                    publicPricing: {
                        label: "GPU processing time",
                        quantity: 1,
                        unit: "GPU second",
                    },
                    countUnits: (_output, input) =>
                        input?.providerBilling?.units ?? 0,
                },
            ],
        },
        outputFormats: { gif: { mode: "native", input_modalities: ["text"] } },
        sizes: [`${HOTSHOT_XL_SIDE_LENGTH}x${HOTSHOT_XL_SIDE_LENGTH}`],
        title: "Hotshot-XL",
        description:
            "Generate a short 512×512 animated GIF from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    } satisfies ModelDefinition;
