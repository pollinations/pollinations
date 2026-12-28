import { z } from "zod";
import { parseHex } from "./contrast.js";

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
const HSL =
    /^hsl\(\s*(-?(?:\d+(?:\.\d+)?|\.\d+))(deg|grad|rad|turn)?\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*\)$/i;

// CSS Color 4 lets the hue carry an angle unit. Convert it to degrees before the
// existing arithmetic, which already wraps negative and large hues.
function hueDegrees(value, unit) {
    switch (unit?.toLowerCase()) {
        case "grad":
            return value * 0.9;
        case "rad":
            return (value * 180) / Math.PI;
        case "turn":
            return value * 360;
        default:
            return value;
    }
}

function hslToRgb(hue, saturation, lightness) {
    const h = ((hue % 360) + 360) % 360;
    const s = saturation / 100;
    const l = lightness / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let channels;
    if (h < 60) channels = [c, x, 0];
    else if (h < 120) channels = [x, c, 0];
    else if (h < 180) channels = [0, c, x];
    else if (h < 240) channels = [0, x, c];
    else if (h < 300) channels = [x, 0, c];
    else channels = [c, 0, x];
    return {
        r: Math.round((channels[0] + m) * 255),
        g: Math.round((channels[1] + m) * 255),
        b: Math.round((channels[2] + m) * 255),
    };
}

function rgbToHsl(r, g, b) {
    const red = r / 255;
    const green = g / 255;
    const blue = b / 255;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const lightness = (max + min) / 2;
    const delta = max - min;
    let hue = 0;
    let saturation = 0;
    if (delta !== 0) {
        saturation = delta / (1 - Math.abs(2 * lightness - 1));
        if (max === red) hue = 60 * (((green - blue) / delta) % 6);
        else if (max === green) hue = 60 * ((blue - red) / delta + 2);
        else hue = 60 * ((red - green) / delta + 4);
    }
    if (hue < 0) hue += 360;
    return {
        // A hue just under 360 rounds to 360, which is 0 on the color wheel.
        h: Math.round(hue) % 360,
        s: Math.round(saturation * 100),
        l: Math.round(lightness * 100),
    };
}

function parseColor(value) {
    const input = value.trim();
    const hex = HEX.exec(input);
    if (hex) {
        const digits = parseHex(input);
        return {
            r: Number.parseInt(digits.slice(1, 3), 16),
            g: Number.parseInt(digits.slice(3, 5), 16),
            b: Number.parseInt(digits.slice(5, 7), 16),
        };
    }
    const rgb = RGB.exec(input);
    if (rgb) {
        const [r, g, b] = rgb.slice(1).map(Number);
        if ([r, g, b].some((channel) => channel > 255)) {
            throw new Error("RGB channels must be between 0 and 255");
        }
        return { r, g, b };
    }
    const hsl = HSL.exec(input);
    if (hsl) {
        const [h, unit, s, l] = hsl.slice(1);
        if (Number(s) > 100 || Number(l) > 100) {
            throw new Error(
                "HSL saturation and lightness must be between 0 and 100%",
            );
        }
        return hslToRgb(hueDegrees(Number(h), unit), Number(s), Number(l));
    }
    throw new Error("color must be #RGB, #RRGGBB, rgb(r,g,b) or hsl(h,s%,l%)");
}

export const colorTools = [
    [
        "convert_color",
        "Convert a CSS color between hex, RGB and HSL. Accepts #RGB, #RRGGBB, rgb(r,g,b) and hsl(h,s%,l%), where the hue may carry a deg, grad, rad or turn unit. Local arithmetic; no network.",
        {
            color: z
                .string()
                .min(4)
                .max(40)
                .describe(
                    "CSS color: #RGB, #RRGGBB, rgb(r,g,b) or hsl(h,s%,l%)",
                ),
        },
        ({ color }) => {
            const { r, g, b } = parseColor(color);
            const hex = `#${[r, g, b]
                .map((channel) => channel.toString(16).padStart(2, "0"))
                .join("")}`;
            return {
                input: color.trim(),
                hex,
                rgb: { r, g, b },
                hsl: rgbToHsl(r, g, b),
            };
        },
    ],
];
