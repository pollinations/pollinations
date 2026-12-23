import { z } from "zod";

// Standard subtractive notation, largest first. This table is the whole
// numeral system: encoding walks it greedily, and 1..3999 is the range it
// can spell without a vinculum (overline) for larger values.
const TABLE = [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
];
const VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

function toRoman(value) {
    let roman = "";
    for (const [amount, numeral] of TABLE) {
        while (value >= amount) {
            roman += numeral;
            value -= amount;
        }
    }
    return roman;
}

// A smaller numeral before a larger one is subtracted (IV = 4, CM = 900).
function fromRoman(roman) {
    let value = 0;
    for (const [index, character] of [...roman].entries())
        value +=
            VALUES[character] < (VALUES[roman[index + 1]] ?? 0)
                ? -VALUES[character]
                : VALUES[character];
    return value;
}

export const romanTools = [
    [
        "roman_numeral",
        "Convert between an integer from 1 to 3999 and its canonical Roman numeral, in either direction. Give exactly one of value or roman. Lowercase roman is accepted; non-canonical forms such as IIII, VV or IC are rejected, as is anything outside 1 to 3999, which standard notation cannot spell without an overline.",
        {
            value: z
                .number()
                .int()
                .min(1)
                .max(3999)
                .optional()
                .describe("Integer to spell as a Roman numeral, 1 to 3999."),
            roman: z
                .string()
                .min(1)
                .max(32)
                .optional()
                .describe(
                    "Roman numeral to read as an integer, for example MCMXCIV. Case-insensitive.",
                ),
        },
        ({ value, roman }) => {
            if ((value === undefined) === (roman === undefined))
                throw new Error("give exactly one of value or roman.");
            if (value !== undefined) return { value, roman: toRoman(value) };
            const normalized = roman.trim().toUpperCase();
            if (!/^[IVXLCDM]+$/.test(normalized))
                throw new Error(
                    `roman ${JSON.stringify(roman)} is not a Roman numeral.`,
                );
            const parsed = fromRoman(normalized);
            // Round-tripping through the encoder is the canonical-form check:
            // IIII parses to 4 but re-encodes as IV, so it is rejected here
            // rather than by a pattern listing every forbidden spelling.
            if (parsed < 1 || parsed > 3999 || toRoman(parsed) !== normalized)
                throw new Error(
                    `roman ${JSON.stringify(roman)} is not a canonical Roman numeral from 1 to 3999.`,
                );
            return { value: parsed, roman: normalized };
        },
    ],
];
