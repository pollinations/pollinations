import { z } from "zod";
import { gcd, parseDecimal } from "./fraction.js";

const f = (numerator, denominator = 1n) => ({ numerator, denominator });

// Conversion factors are exact fractions against each category's base unit, so converting
// between two units is one multiplication and one division of fractions and loses nothing.
// Floats would not: one inch is 0.0254 m, and 100 inches times that is 2.5399999999999996 m
// as a double.
const CATEGORIES = {
    length: {
        base: "m",
        units: {
            m: f(1n),
            km: f(1000n),
            cm: f(1n, 100n),
            mm: f(1n, 1000n),
            um: f(1n, 1000000n),
            nm: f(1n, 1000000000n),
            in: f(254n, 10000n),
            ft: f(3048n, 10000n),
            yd: f(9144n, 10000n),
            mi: f(1609344n, 1000n),
            nmi: f(1852n),
        },
    },
    mass: {
        base: "kg",
        units: {
            kg: f(1n),
            g: f(1n, 1000n),
            mg: f(1n, 1000000n),
            t: f(1000n),
            lb: f(45359237n, 100000000n),
            oz: f(45359237n, 1600000000n),
            st: f(6350293180n, 1000000000n),
        },
    },
    volume: {
        base: "l",
        units: {
            l: f(1n),
            ml: f(1n, 1000n),
            cl: f(1n, 100n),
            dl: f(1n, 10n),
            m3: f(1000n),
            // A US gallon is 3.785411784 l and an imperial one 4.54609 l, exactly, and they
            // are not interchangeable: 1 gal_us is 0.8326742 gal_uk.
            gal_us: f(473176473n, 125000000n),
            gal_uk: f(454609n, 100000n),
            floz_us: f(473176473n, 16000000000n),
            cup_us: f(473176473n, 2000000000n),
            tbsp_us: f(473176473n, 32000000000n),
            tsp_us: f(473176473n, 96000000000n),
        },
    },
    area: {
        base: "m2",
        units: {
            m2: f(1n),
            km2: f(1000000n),
            cm2: f(1n, 10000n),
            ha: f(10000n),
            acre: f(40468564224n, 10000000n),
            ft2: f(9290304n, 100000000n),
            in2: f(64516n, 100000000n),
            yd2: f(83612736n, 100000000n),
            mi2: f(2589988110336n, 1000000n),
        },
    },
    speed: {
        base: "m/s",
        units: {
            "m/s": f(1n),
            "km/h": f(5n, 18n),
            mph: f(44704n, 100000n),
            // One knot is one nautical mile (1852 m) per hour.
            kn: f(463n, 900n),
            "ft/s": f(3048n, 10000n),
        },
    },
    // Case matters here: kB is a kilobyte and kb a kilobit. Decimal prefixes are powers of
    // 1000, binary ones (KiB, MiB) powers of 1024.
    data: {
        base: "B",
        units: {
            B: f(1n),
            kB: f(1000n),
            KB: f(1000n),
            MB: f(1000000n),
            GB: f(1000000000n),
            TB: f(1000000000000n),
            KiB: f(1024n),
            MiB: f(1048576n),
            GiB: f(1073741824n),
            TiB: f(1099511627776n),
            bit: f(1n, 8n),
            b: f(1n, 8n),
            kbit: f(125n),
            kb: f(125n),
            Mbit: f(125000n),
            Mb: f(125000n),
            Gbit: f(125000000n),
            Gb: f(125000000n),
        },
    },
};

// Spelled-out names for the area, speed and data units, matched case-sensitively like the
// symbols, so "bytes" is unambiguous where "b" (a bit) and "B" (a byte) are not.
const ALIASES = {
    hectare: "ha",
    hectares: "ha",
    acres: "acre",
    mps: "m/s",
    kph: "km/h",
    kmh: "km/h",
    knot: "kn",
    knots: "kn",
    kt: "kn",
    fps: "ft/s",
    byte: "B",
    bytes: "B",
    kilobyte: "kB",
    kilobytes: "kB",
    megabyte: "MB",
    megabytes: "MB",
    gigabyte: "GB",
    gigabytes: "GB",
    terabyte: "TB",
    terabytes: "TB",
    kibibyte: "KiB",
    kibibytes: "KiB",
    mebibyte: "MiB",
    mebibytes: "MiB",
    gibibyte: "GiB",
    gibibytes: "GiB",
    tebibyte: "TiB",
    tebibytes: "TiB",
    bits: "bit",
    kilobit: "kbit",
    kilobits: "kbit",
    megabit: "Mbit",
    megabits: "Mbit",
    gigabit: "Gbit",
    gigabits: "Gbit",
};

const canonical = (unit) =>
    Object.hasOwn(ALIASES, unit) ? ALIASES[unit] : unit;

// Temperature is affine rather than proportional: 0 °C is 32 °F, so a single factor cannot
// express it. Every pair goes through Celsius, with 273.15 K = 0 °C kept exact as 27315/100.
const TEMPERATURES = ["C", "F", "K"];

function reduce(value) {
    const divisor = gcd(value.numerator, value.denominator);
    return {
        numerator: value.numerator / divisor,
        denominator: value.denominator / divisor,
    };
}

const multiply = (a, b) =>
    reduce({
        numerator: a.numerator * b.numerator,
        denominator: a.denominator * b.denominator,
    });

function divide(a, b) {
    if (b.numerator === 0n)
        throw new Error("division by zero in a conversion factor.");
    return reduce({
        numerator: a.numerator * b.denominator,
        denominator: a.denominator * b.numerator,
    });
}

const add = (a, b) =>
    reduce({
        numerator: a.numerator * b.denominator + b.numerator * a.denominator,
        denominator: a.denominator * b.denominator,
    });

const whole = (value) => ({ numerator: value, denominator: 1n });

// A decimal string read as an exact fraction, so "0.1" is 1/10 rather than the double
// 0.1000000000000000055511151231257827.
function parseValue(value) {
    const text = value.trim();
    const sign = text.startsWith("-") ? -1n : 1n;
    try {
        const { numerator, denominator } = parseDecimal(
            text.replace(/^[+-]/, ""),
        );
        return reduce({ numerator: sign * numerator, denominator });
    } catch (error) {
        throw new Error(`value ${JSON.stringify(value)} ${error.message}`);
    }
}

// Object.hasOwn, so a name such as "toString" is an unknown unit rather than an
// inherited method.
function categoryOf(unit) {
    if (TEMPERATURES.includes(unit)) return "temperature";
    for (const [name, table] of Object.entries(CATEGORIES))
        if (Object.hasOwn(table.units, unit)) return name;
    throw new Error(
        `unknown unit ${JSON.stringify(unit)}. The units of each category are listed in this tool's description.`,
    );
}

// At most `significantDigits` significant digits, rounding half up. Significant rather than
// fixed decimals, so 1e-9 km keeps its magnitude and 100 in to cm still reads 254.
function render(value, significantDigits = 12) {
    let numerator = value.numerator;
    const denominator = value.denominator;
    const negative = numerator < 0n;
    if (negative) numerator = -numerator;

    const integerPart = numerator / denominator;
    let remainder = numerator % denominator;
    const integerDigits = integerPart.toString();
    if (remainder === 0n) return (negative ? "-" : "") + integerDigits;

    // A non-integer result with more integer digits than the precision cap
    // must round at the first dropped place, not at the unit place.
    if (integerDigits.length > significantDigits) {
        const scale = 10n ** BigInt(integerDigits.length - significantDigits);
        const divisor = denominator * scale;
        let rounded = numerator / divisor;
        if ((numerator % divisor) * 2n >= divisor) rounded += 1n;
        return (negative ? "-" : "") + (rounded * scale).toString();
    }

    const digits = [...integerDigits].map(Number);
    let significant = integerPart === 0n ? 0 : integerDigits.length;
    while (remainder !== 0n && significant < significantDigits) {
        remainder *= 10n;
        const digit = Number(remainder / denominator);
        remainder %= denominator;
        digits.push(digit);
        if (significant > 0 || digit !== 0) significant += 1;
    }

    let roundUp = false;
    if (remainder !== 0n) {
        remainder *= 10n;
        roundUp = remainder / denominator >= 5n;
    }

    let point = integerDigits.length;
    if (roundUp) {
        let index = digits.length - 1;
        for (;;) {
            if (index < 0) {
                digits.unshift(1);
                point += 1;
                break;
            }
            if (digits[index] < 9) {
                digits[index] += 1;
                break;
            }
            digits[index] = 0;
            index -= 1;
        }
    }

    const head = digits.slice(0, point).join("");
    const tail = digits.slice(point).join("").replace(/0+$/, "");
    return (negative ? "-" : "") + (tail ? `${head}.${tail}` : head);
}

function toCelsius(value, unit) {
    switch (unit) {
        case "C":
            return value;
        case "F":
            return multiply(add(value, whole(-32n)), f(5n, 9n));
        case "K":
            return add(value, f(-27315n, 100n));
        default:
            throw new Error(
                `unknown temperature unit ${JSON.stringify(unit)}.`,
            );
    }
}

function fromCelsius(value, unit) {
    switch (unit) {
        case "C":
            return value;
        case "F":
            return add(multiply(value, f(9n, 5n)), whole(32n));
        case "K":
            return add(value, f(27315n, 100n));
        default:
            throw new Error(
                `unknown temperature unit ${JSON.stringify(unit)}.`,
            );
    }
}

export const unitTools = [
    [
        "convert_units",
        "Convert a value between units of length, mass, volume, area, speed, data size or temperature, using exact fractions instead of floating point, so 100 in to cm is 254 and not 253.99999999999997. Unit names are case-sensitive. Length: m, km, cm, mm, um, nm, in, ft, yd, mi, nmi. Mass: kg, g, mg, t, lb, oz, st. Volume: l, ml, cl, dl, m3, gal_us, gal_uk, floz_us, cup_us, tbsp_us, tsp_us. Area: m2, km2, cm2, ha, acre, ft2, in2, yd2, mi2. Speed: m/s, km/h, mph, kn, ft/s. Data: B, kB (or KB), MB, GB, TB, KiB, MiB, GiB, TiB in bytes; bit (b), kbit (kb), Mbit (Mb), Gbit (Gb) in bits. Spelled-out names such as hectares, kph, knots, bytes or gigabits work too. Temperature: C, F, K, which goes through Celsius because it is affine and not proportional. The value is a string so decimals arrive exact.",
        {
            value: z
                .string()
                .min(1)
                .max(64)
                .describe(
                    'The amount to convert, as a decimal string such as "12.5".',
                ),
            from: z
                .string()
                .min(1)
                .describe('Unit to convert from, such as "in".'),
            to: z.string().min(1).describe('Unit to convert to, such as "cm".'),
        },
        ({ value, from: fromName, to: toName }) => {
            const from = canonical(fromName);
            const to = canonical(toName);
            const amount = parseValue(value);
            const category = categoryOf(from);
            if (categoryOf(to) !== category)
                throw new Error(
                    `cannot convert ${JSON.stringify(from)} to ${JSON.stringify(to)}: they are not units of the same category.`,
                );
            if (category === "temperature")
                return {
                    result: render(fromCelsius(toCelsius(amount, from), to)),
                    unit: to,
                };
            const { units } = CATEGORIES[category];
            return {
                result: render(
                    divide(multiply(amount, units[from]), units[to]),
                ),
                unit: to,
            };
        },
    ],
];
