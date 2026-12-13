import { describe, expect, it } from "vitest";
import { legacyGifSelection } from "./legacy-gif";

const svg = {
    id: "vector",
    category: "image",
    outputFormats: {
        svg: { mode: "native", input_modalities: ["text"] as string[] },
    },
} as const;
const gif = {
    id: "animation",
    category: "image",
    outputFormats: {
        gif: { mode: "native", input_modalities: ["text"] as string[] },
    },
} as const;
const selectableGif = {
    id: "selectable-animation",
    category: "image",
    outputFormats: {
        gif: { mode: "selectable", input_modalities: ["text"] as string[] },
    },
} as const;
const still = { id: "still", category: "image" };

describe("legacy GIF deep links", () => {
    it("does not select an SVG model instead of a native GIF model", () => {
        expect(legacyGifSelection([svg, still, gif])).toEqual({
            model: "animation",
            format: undefined,
        });
    });

    it("sets the GIF option when the selected model needs it", () => {
        expect(legacyGifSelection([svg, selectableGif])).toEqual({
            model: "selectable-animation",
            format: "gif",
        });
    });

    it("uses an ordinary image fallback rather than vector output if no GIF model is available", () => {
        expect(legacyGifSelection([svg, still]).model).toBe("still");
    });

    it("keeps an explicitly linked image model when migrating a legacy link", () => {
        expect(legacyGifSelection([gif, still], still).model).toBe("still");
    });
});
