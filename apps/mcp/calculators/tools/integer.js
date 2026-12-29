import { z } from "zod";

// Largest input we accept, per operand. BigInt has no ceiling of its own, but a tool that
// accepts unbounded input is a way to spend someone else's CPU, so both the inputs and the
// estimated size of the result are bounded.
const MAX_INPUT_DIGITS = 10000;
const MAX_RESULT_DIGITS = 100000;
// 100000 bits is about 30103 decimal digits, which keeps a left shift of the largest
// accepted operand under MAX_RESULT_DIGITS.
const MAX_SHIFT = 100000n;

function parseInteger(value, operand) {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text))
        throw new Error(
            `${operand} is not a decimal integer: ${JSON.stringify(value)}.`,
        );
    const digits = text.replace(/^[+-]/, "").length;
    if (digits > MAX_INPUT_DIGITS)
        throw new Error(
            `${operand} has ${digits} digits, at most ${MAX_INPUT_DIGITS} are accepted.`,
        );
    return BigInt(text);
}

// Decimal digits in |base| ** exponent, without building the value. Counting the
// base's digits times the exponent rejects results that fit: 10**50001 has 50002
// digits, not the 100002 that bound suggests. The leading-digit logarithm
// is approximate: near the digit cap the rounded product can straddle an integer.
// Keep the cheap estimate for clearly oversized results and verify the exact
// digit count in the one-digit ambiguity band.
function estimatedDigits(base, exponent) {
    const magnitude = base < 0n ? -base : base;
    if (magnitude <= 1n) return 1;
    const text = magnitude.toString();
    const leading = text.slice(0, 16);
    const log10 = Math.log10(Number(leading)) + text.length - leading.length;
    return Math.floor(Number(exponent) * log10) + 1;
}

function gcd(a, b) {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b !== 0n) [a, b] = [b, a % b];
    return a;
}

function shiftAmount(value) {
    if (value < 0n) throw new Error("the shift amount must not be negative.");
    if (value > MAX_SHIFT)
        throw new Error(
            `the shift amount ${value} is over the ${MAX_SHIFT} limit.`,
        );
    return value;
}

function apply(operator, a, b) {
    switch (operator) {
        case "add":
            return a + b;
        case "subtract":
            return a - b;
        case "multiply":
            return a * b;
        case "divide":
            if (b === 0n) throw new Error("division by zero.");
            // BigInt division truncates toward zero.
            return a / b;
        case "modulo":
            if (b === 0n)
                throw new Error("the divisor of a modulo must not be zero.");
            return a % b;
        case "power": {
            if (b < 0n)
                throw new Error(
                    "the exponent must not be negative, the result would not be an integer.",
                );
            // Checked before computing: 2**1000000 is about a megabyte of digits and takes
            // far longer to build than a caller expects to wait.
            const estimated = estimatedDigits(a, b);
            if (estimated > MAX_RESULT_DIGITS + 1)
                throw new Error(
                    `the result would have roughly ${estimated} digits, over the ${MAX_RESULT_DIGITS} limit.`,
                );
            const result = a ** b;
            if (estimated >= MAX_RESULT_DIGITS) {
                const digits = result.toString().length - Number(result < 0n);
                if (digits > MAX_RESULT_DIGITS)
                    throw new Error(
                        `the result would have ${digits} digits, over the ${MAX_RESULT_DIGITS} limit.`,
                    );
            }
            return result;
        }
        case "gcd":
            return gcd(a, b);
        // Bitwise operators treat negative numbers as infinite two's complement, like
        // BigInt itself, so no fixed width is assumed.
        case "and":
            return a & b;
        case "or":
            return a | b;
        case "xor":
            return a ^ b;
        case "shift_left":
            return a << shiftAmount(b);
        case "shift_right":
            // Rounds toward negative infinity: -8 >> 1 is -4, -7 >> 1 is -4.
            return a >> shiftAmount(b);
        default:
            throw new Error(`unknown operator ${JSON.stringify(operator)}.`);
    }
}

export const integerTools = [
    [
        "integer_math",
        "Exact arithmetic on arbitrarily large decimal integers, evaluated with BigInt, so nothing is rounded and no digit is lost. Operands are strings: a JSON number cannot carry more than about 15 significant digits, so 12345678901234567890 arrives intact. Operators are add, subtract, multiply, divide and modulo (truncating toward zero), power (non-negative integer exponent), gcd, and the bitwise and, or, xor, shift_left and shift_right (b is the number of bits, at most 100000; negative numbers act as infinite two's complement).",
        {
            a: z
                .string()
                .min(1)
                .max(12000)
                .describe(
                    'Left operand, a decimal integer such as "12345678901234567890".',
                ),
            operator: z
                .enum([
                    "add",
                    "subtract",
                    "multiply",
                    "divide",
                    "modulo",
                    "power",
                    "gcd",
                    "and",
                    "or",
                    "xor",
                    "shift_left",
                    "shift_right",
                ])
                .describe("Operation to apply to a and b."),
            b: z
                .string()
                .min(1)
                .max(12000)
                .describe(
                    "Right operand, the exponent for power, or the bit count for a shift.",
                ),
        },
        ({ a, operator, b }) => {
            const left = parseInteger(a, "a");
            const right = parseInteger(b, "b");
            return { result: apply(operator, left, right).toString() };
        },
    ],
    [
        "allocate_units",
        "Split a whole total (e.g. cents, seats or stock) in proportion to integer weights. Returns shares in input order that add up to the total. Largest fractional remainders get the extra units, with ties going to earlier entries. Use equal weights for an even split.",
        {
            total: z.number().int().nonnegative(),
            weights: z.array(z.number().int().nonnegative()).min(1).max(100),
        },
        ({ total, weights }) => {
            const sum = weights.reduce(
                (acc, weight) => acc + BigInt(weight),
                0n,
            );
            if (sum === 0n)
                throw new Error("At least one weight must be positive.");

            // Products can exceed the safe integer range even when every share fits.
            const products = weights.map(
                (weight) => BigInt(total) * BigInt(weight),
            );
            const shares = products.map((value) => Number(value / sum));
            const left = total - shares.reduce((acc, share) => acc + share, 0);
            const order = products.map((value, index) => ({
                index,
                remainder: value % sum,
            }));
            order.sort((a, b) => Number(b.remainder - a.remainder));
            for (let i = 0; i < left; i++) shares[order[i].index]++;
            return { shares };
        },
    ],
];
