import assert from "node:assert/strict";
import test from "node:test";
import { colorTools } from "./tools/color.js";

const convertColor = colorTools[0][3];

test("convert_color accepts CSS angle units for the hue", () => {
    // CSS Color 4 angle units all describe the same 180-degree hue here.
    for (const color of [
        "hsl(180deg, 100%, 50%)",
        "hsl(200grad, 100%, 50%)",
        "hsl(.5turn, 100%, 50%)",
        "hsl(3.141592653589793rad, 100%, 50%)",
    ]) {
        assert.equal(convertColor({ color }).hex, "#00ffff", color);
    }
    // An unknown unit is still rejected.
    assert.throws(
        () => convertColor({ color: "hsl(180px, 100%, 50%)" }),
        /color must be/,
    );
});
