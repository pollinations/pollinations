import { describe, expect, it } from "vitest";
import { imageDimensions } from "./image-dimensions";

describe("Playground custom image dimensions", () => {
    it("leaves a blank side to the API default", () => {
        expect(imageDimensions(" ", "1024")).toEqual({
            size: { width: undefined, height: 1024 },
            error: null,
        });
    });
    it("accepts the minimum side and a normal size", () => {
        expect(imageDimensions("16", "1024")).toEqual({
            size: { width: 16, height: 1024 },
            error: null,
        });
    });
    it.each(["0", "15", "-16", "16.5", "Infinity", "wide"])(
        "rejects invalid width %s instead of silently defaulting or sending it",
        (width) => {
            expect(imageDimensions(width, "1024").error).toBe(
                "Width must be a whole number of at least 16 px.",
            );
        },
    );
    it("checks the height independently", () => {
        expect(imageDimensions("", "15").error).toBe(
            "Height must be a whole number of at least 16 px.",
        );
    });
});
