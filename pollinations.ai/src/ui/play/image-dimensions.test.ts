import { describe, expect, it } from "vitest";
import { imageDimensions, MIN_IMAGE_DIMENSION } from "./image-dimensions";

describe("imageDimensions", () => {
    it("treats blank fields as Auto", () => {
        expect(imageDimensions("", "")).toEqual({
            width: undefined,
            height: undefined,
            widthError: null,
            heightError: null,
            error: null,
        });
        expect(imageDimensions("  ", " ")).toMatchObject({
            width: undefined,
            height: undefined,
            error: null,
        });
    });

    it("parses whole numbers at or above the minimum side length", () => {
        expect(imageDimensions("16", "1024")).toEqual({
            width: 16,
            height: 1024,
            widthError: null,
            heightError: null,
            error: null,
        });
        expect(imageDimensions("3840", "2160")).toMatchObject({
            width: 3840,
            height: 2160,
            error: null,
        });
        expect(imageDimensions(` ${MIN_IMAGE_DIMENSION} `, "")).toMatchObject({
            width: MIN_IMAGE_DIMENSION,
            height: undefined,
            error: null,
        });
    });

    it.each(["15", "0", "-16", "16.5", "abc", "Infinity"])(
        "rejects %s as a width",
        (value) => {
            const result = imageDimensions(value, "");
            expect(result.width).toBeUndefined();
            expect(result.widthError).toContain("Width");
            expect(result.heightError).toBeNull();
            expect(result.error).toBe(result.widthError);
        },
    );

    it("rejects a non-integer or too-small height", () => {
        const result = imageDimensions("", "16.5");
        expect(result.height).toBeUndefined();
        expect(result.heightError).toContain("Height");
        expect(result.widthError).toBeNull();
        expect(result.error).toBe(result.heightError);
    });

    it("reports both invalid fields together without sending values", () => {
        const result = imageDimensions("15", "16.5");
        expect(result.width).toBeUndefined();
        expect(result.height).toBeUndefined();
        expect(result.widthError).toContain("Width");
        expect(result.heightError).toContain("Height");
        expect(result.error).toContain("Width and height");
    });
});
