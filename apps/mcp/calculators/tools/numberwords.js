import { z } from "zod";

// English cardinal words, American style (no "and"), carried as strings so
// BigInt keeps every digit exact. The ceiling is deliberate: words past
// vigintillion-scale stop being useful to agents and start being wrong
// faster than they are useful, so anything at or beyond 10^66 is rejected
// with the cap named instead of answered.
const ONES = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
];
const TENS = [
    "",
    "",
    "twenty",
    "thirty",
    "forty",
    "fifty",
    "sixty",
    "seventy",
    "eighty",
    "ninety",
];
// Index i names the scale of the i-th 3-digit group: groups[1] = thousands.
const SCALES = [
    "",
    " thousand",
    " million",
    " billion",
    " trillion",
    " quadrillion",
    " quintillion",
    " sextillion",
    " septillion",
    " octillion",
    " nonillion",
    " decillion",
    " undecillion",
    " duodecillion",
    " tredecillion",
    " quattuordecillion",
    " quindecillion",
    " sexdecillion",
    " septendecillion",
    " octodecillion",
    " novemdecillion",
    " vigintillion",
];
const MAX_GROUPS = SCALES.length; // 22 groups = 66 digits

function threeDigits(n) {
    const parts = [];
    const hundreds = Math.floor(n / 100);
    const rest = n % 100;
    if (hundreds > 0) parts.push(`${ONES[hundreds]} hundred`);
    if (rest > 0) {
        if (rest < 20) parts.push(ONES[rest]);
        else {
            const word = TENS[Math.floor(rest / 10)];
            const ones = rest % 10;
            parts.push(ones > 0 ? `${word}-${ONES[ones]}` : word);
        }
    }
    return parts.join(" ");
}

function integerWords(digits) {
    // digits is a plain digit string with no sign and no leading zeros.
    const groups = [];
    for (let end = digits.length; end > 0; end -= 3) {
        const start = Math.max(end - 3, 0);
        groups.unshift(Number(digits.slice(start, end)));
    }
    if (groups.length > MAX_GROUPS)
        throw new Error(
            `value is at or beyond 10^66; this tool stops at ${MAX_GROUPS} groups (up to vigintillion scale) instead of producing words nobody reads.`,
        );
    const parts = [];
    for (let i = 0; i < groups.length; i += 1) {
        const scaleIndex = groups.length - 1 - i;
        if (groups[i] === 0) continue;
        const words = threeDigits(groups[i]);
        parts.push(scaleIndex === 0 ? words : `${words}${SCALES[scaleIndex]}`);
    }
    return parts.join(" ");
}

function wordsFor(whole, frac, negative) {
    const magnitude = integerWords(whole);
    // "-0" and "-0.0" are zero; "-0.5" keeps its sign.
    const isZero = whole === "0" && !/[1-9]/.test(frac ?? "");
    const sign = negative && !isZero ? "negative " : "";
    let out = `${sign}${magnitude || "zero"}`;
    if (frac !== undefined && frac !== "") {
        // Fractional digits are read digit by digit, the way people say
        // amounts aloud: 3.14 is "three point one four".
        const digitWords = [...frac].map((d) => ONES[Number(d)]).join(" ");
        out += ` point ${digitWords}`;
    }
    return out;
}

export const numberWordsTools = [
    [
        "number_to_words",
        "Spell an exact number out in English cardinal words, American style without 'and': 1234567 becomes 'one million two hundred thirty-four thousand five hundred sixty-seven'. Built for scripts agents write badly themselves: TTS prompts, invoice and receipt amounts, narration for generated audio. Values are carried as digit strings with BigInt-grade exactness, so 9007199254740993 is spelled exactly instead of collapsing to a float. A leading sign is accepted and spoken as 'negative'; a decimal part is read digit by digit after 'point' (3.14 is 'three point one four'). Integers at or beyond 10^66 are rejected with the cap named rather than answered, and fraction digits stop at 20.",
        {
            value: z
                .string()
                .regex(/^[+-]?\d+(\.\d{1,20})?$/)
                .max(90)
                .describe(
                    "A plain decimal number, for example '1234567', '-42', or '3.14'. No scientific notation or thousands separators.",
                ),
        },
        ({ value }) => {
            const negative = value.startsWith("-");
            const [whole, frac] = value.split(".");
            const digits = whole.replace(/^[+-]/, "").replace(/^0+(?=\d)/, "");
            return { words: wordsFor(digits || "0", frac, negative) };
        },
    ],
];
