import { z } from "zod";
import { parseDecimal } from "./fraction.js";

const length = z
    .string()
    .trim()
    .max(16)
    .regex(/^\d+(?:\.\d+)?$/);
const pixels = z.number().int().min(1).max(1_000_000);

export const printTools = [
    [
        "print_dimensions",
        "Calculate minimum image pixels for a print at a target PPI, including bleed on all four edges. Optionally check a source image without stretching it: report the effective PPI when scaled to cover the print and cropped to fit. Width, height and bleed are decimal strings in the same unit.",
        {
            width: length.describe(
                "Finished width after trimming, e.g. '210'.",
            ),
            height: length.describe(
                "Finished height after trimming, e.g. '297'.",
            ),
            unit: z.enum(["mm", "cm", "in"]),
            bleed: length
                .default("0")
                .describe(
                    "Extra length per edge, not the total across both edges.",
                ),
            ppi: z
                .number()
                .int()
                .min(1)
                .max(9600)
                .default(300)
                .describe("Target pixels per inch."),
            image: z
                .object({ width: pixels, height: pixels })
                .optional()
                .describe(
                    "Source width and height in pixels, in print orientation.",
                ),
        },
        ({ width, height, unit, bleed, ppi, image }) => {
            const edge = parseDecimal(bleed);
            // One inch is exactly 25.4 mm or 2.54 cm. Keep both axes
            // rational until rounding up to whole pixels.
            const scale = { mm: 10n, cm: 100n, in: 254n }[unit];
            function inches(value) {
                const trim = parseDecimal(value);
                if (trim.numerator === 0n)
                    throw new Error("Finished dimensions must be positive.");
                const n =
                    (trim.numerator * edge.denominator +
                        2n * edge.numerator * trim.denominator) *
                    scale;
                const d = trim.denominator * edge.denominator * 254n;
                const required = (n * BigInt(ppi) + d - 1n) / d;
                if (required > 1_000_000n)
                    throw new Error(
                        "Print exceeds 1,000,000 pixels on one axis.",
                    );
                return {
                    required: Number(required),
                    inches: Number(n) / Number(d),
                };
            }
            const x = inches(width);
            const y = inches(height);
            const minimum_pixels = { width: x.required, height: y.required };
            if (!image) return { minimum_pixels, ppi };
            const effective = Math.min(
                image.width / x.inches,
                image.height / y.inches,
            );
            return {
                minimum_pixels,
                ppi,
                effective_ppi: Number(effective.toFixed(2)),
                meets_target:
                    image.width >= x.required && image.height >= y.required,
            };
        },
    ],
];
