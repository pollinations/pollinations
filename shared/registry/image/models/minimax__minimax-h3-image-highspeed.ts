import { perMillion } from "../../price-helpers";
import { MINIMAX_H3_IMAGE } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "minimax/minimax-h3-image-highspeed";

export default {
        ...MINIMAX_H3_IMAGE,
        aliases: ["minimax-h3-image-highspeed"],
        title: "MiniMax H3 Image Highspeed",
        description:
            "Generate images quickly at up to 4K and combine up to 16 references in a single edit",
        cost: {
            promptTextTokens: perMillion(2.3),
            promptImageTokens: perMillion(3),
            completionImageTokens: perMillion(7.6),
        },
    } satisfies ModelDefinition;
