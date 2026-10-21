import { perMillion } from "../../price-helpers";
import { MINIMAX_H3_IMAGE } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "minimax/minimax-h3-image";

export default {
        ...MINIMAX_H3_IMAGE,
        aliases: ["minimax-h3-image"],
        title: "MiniMax H3 Image",
        description:
            "Generate images up to 4K and combine up to 16 references in a single edit",
        cost: {
            promptTextTokens: perMillion(2.3),
            promptImageTokens: perMillion(1.5),
            completionImageTokens: perMillion(3.8),
        },
    } satisfies ModelDefinition;
