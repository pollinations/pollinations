import { z } from "zod";
import { gcd } from "./fraction.js";

// Exact arithmetic over BigInt fractions. Number is never used for a value, so
// 0.1 + 0.2 is exactly 3/10 here, where Number gives 0.30000000000000004, and
// 1/3 is reported as the fraction it is instead of a silently rounded float.
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
// A 200-character expression can nest deeply enough to overflow the stack.
const MAX_DEPTH = 20;
// An exponent beyond this would build a BigInt with more digits than the input
// is worth, and the work grows with every multiplication.
const MAX_EXPONENT = 100;

function rational(numerator, denominator = 1n) {
    if (denominator === 0n) throw new Error("Division by zero.");
    const sign = denominator < 0n ? -1n : 1n;
    const divisor = gcd(numerator, denominator) || 1n;
    return {
        numerator: (sign * numerator) / divisor,
        denominator: (sign * denominator) / divisor,
    };
}

function fromDecimal(text) {
    const [mantissa, exponentText] = text.toLowerCase().split("e");
    const exponent = exponentText === undefined ? 0 : Number(exponentText);
    if (Math.abs(exponent) > MAX_EXPONENT)
        throw new Error(
            `Exponent in ${text} is past the limit of ${MAX_EXPONENT}.`,
        );
    const [whole, fraction = ""] = mantissa.split(".");
    const digits = `${whole}${fraction}` === "" ? "0" : `${whole}${fraction}`;
    const value = BigInt(digits);
    const scale = fraction.length - exponent;
    return scale >= 0
        ? rational(value, 10n ** BigInt(scale))
        : rational(value * 10n ** BigInt(-scale));
}

function add(left, right) {
    return rational(
        left.numerator * right.denominator + right.numerator * left.denominator,
        left.denominator * right.denominator,
    );
}

function subtract(left, right) {
    return rational(
        left.numerator * right.denominator - right.numerator * left.denominator,
        left.denominator * right.denominator,
    );
}

function multiply(left, right) {
    return rational(
        left.numerator * right.numerator,
        left.denominator * right.denominator,
    );
}

function divide(left, right) {
    if (right.numerator === 0n) throw new Error("Division by zero.");
    return rational(
        left.numerator * right.denominator,
        left.denominator * right.numerator,
    );
}

// Recursive descent: expression = term (("+" | "-") term)*,
// term = unary (("*" | "/") unary)*, unary = ("+" | "-") unary | primary,
// primary = number | "(" expression ")". No eval, and no implicit
// multiplication: "2(3)" is an error, not 6.
function parse(expression) {
    let index = 0;
    let depth = 0;

    function skipWhitespace() {
        // Tabs and newlines are as valid between tokens as a space, especially
        // when the expression is pasted from a multi-line prompt.
        while (expression[index] !== undefined && /\s/.test(expression[index]))
            index += 1;
    }

    function fail(message) {
        throw new Error(`${message} at position ${index + 1}.`);
    }

    function primary() {
        skipWhitespace();
        if (expression[index] === "(") {
            index += 1;
            depth += 1;
            if (depth > MAX_DEPTH) fail("Parentheses are nested too deeply");
            const value = sum();
            skipWhitespace();
            if (expression[index] !== ")") fail('Expected ")"');
            index += 1;
            depth -= 1;
            return value;
        }
        const match = NUMBER.exec(expression.slice(index));
        if (match === null) fail(`Expected a number, found ${describe()}`);
        index += match[0].length;
        return fromDecimal(match[0]);
    }

    function unary() {
        skipWhitespace();
        const sign = expression[index];
        if (sign === "+" || sign === "-") {
            index += 1;
            const value = unary();
            return sign === "-"
                ? rational(-value.numerator, value.denominator)
                : value;
        }
        return primary();
    }

    function product() {
        let value = unary();
        for (;;) {
            skipWhitespace();
            const operator = expression[index];
            if (operator !== "*" && operator !== "/") return value;
            index += 1;
            const right = unary();
            value =
                operator === "*"
                    ? multiply(value, right)
                    : divide(value, right);
        }
    }

    function sum() {
        let value = product();
        for (;;) {
            skipWhitespace();
            const operator = expression[index];
            if (operator !== "+" && operator !== "-") return value;
            index += 1;
            const right = product();
            value =
                operator === "+" ? add(value, right) : subtract(value, right);
        }
    }

    function describe() {
        const character = expression[index];
        return character === undefined
            ? "the end of the expression"
            : JSON.stringify(character);
    }

    const value = sum();
    skipWhitespace();
    if (index !== expression.length) fail(`Unexpected ${describe()}`);
    return value;
}

// Render the exact fraction as a decimal, rounded half away from zero after
// `digits` places. `exact` says whether the printed value is the whole number.
function toDecimal(value, digits) {
    const { numerator, denominator } = value;
    if (denominator === 1n) return { value: `${numerator}`, exact: true };
    // The sign comes from the numerator: the truncated quotient is 0 for a value under
    // one unit at this precision, so -2/3 at 0 digits would otherwise round to 1.
    const negative = numerator < 0n;
    const scaled = (negative ? -numerator : numerator) * 10n ** BigInt(digits);
    let printed = scaled / denominator;
    const rest = scaled % denominator;
    if (rest * 2n >= denominator) printed += 1n;

    let text = printed.toString().padStart(digits + 1, "0");
    const whole = text.slice(0, text.length - digits);
    const fraction = text.slice(text.length - digits).replace(/0+$/, "");
    text = fraction === "" ? whole : `${whole}.${fraction}`;
    // A value that rounds to zero is "0", not "-0".
    return {
        value: negative && printed !== 0n ? `-${text}` : text,
        exact: rest === 0n,
    };
}

export const expressionTools = [
    [
        "evaluate_expression",
        "Evaluate an arithmetic expression exactly, locally: +, -, *, /, parentheses and unary signs over decimal numbers. Values are BigInt fractions, never floats, so 0.1 + 0.2 is 0.3 rather than 0.30000000000000004 and 9007199254740993 + 1 keeps its last digit. Results that do not terminate, such as 1/3, are rounded half away from zero to `digits` decimal places and returned with exact false and the exact fraction. Division by zero and malformed expressions are rejected. No network or model calls.",
        {
            expression: z
                .string()
                .min(1)
                .max(200)
                .describe(
                    "Arithmetic to evaluate, for example '(1.5 + 2) * 3 / 4' or '1e3 - 0.25'.",
                ),
            digits: z
                .number()
                .int()
                .min(0)
                .max(20)
                .default(12)
                .describe(
                    "Decimal places kept when the result does not terminate.",
                ),
        },
        ({ expression, digits }) => {
            const value = parse(expression);
            const printed = toDecimal(value, digits);
            const result = {
                expression,
                value: printed.value,
                exact: printed.exact,
            };
            if (!printed.exact)
                result.fraction = `${value.numerator}/${value.denominator}`;
            return result;
        },
    ],
];
