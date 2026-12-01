import { z } from "zod";

// All arithmetic is exact BigInt over bits; a float never touches the value.
// The kB (1000 B) vs KiB (1024 B) mix-up is the classic agent mistake, and
// Number rounding starts drifting on exactly this kind of scale math, so
// every conversion is integer-only and every returned string is exact.
const BYTE_LADDERS = {
    decimal: [
        ["B", 8n],
        ["kB", 8000n],
        ["MB", 8000000n],
        ["GB", 8000000000n],
        ["TB", 8000000000000n],
        ["PB", 8000000000000000n],
        ["EB", 8000000000000000000n],
    ],
    binary: [
        ["B", 8n],
        ["KiB", 8n * 1024n],
        ["MiB", 8n * 1024n ** 2n],
        ["GiB", 8n * 1024n ** 3n],
        ["TiB", 8n * 1024n ** 4n],
        ["PiB", 8n * 1024n ** 5n],
        ["EiB", 8n * 1024n ** 6n],
    ],
};
const BIT_LADDERS = {
    decimal: [
        ["bit", 1n],
        ["kbit", 1000n],
        ["Mbit", 1000000n],
        ["Gbit", 1000000000n],
        ["Tbit", 1000000000000n],
    ],
    binary: [
        ["bit", 1n],
        ["Kibit", 1024n],
        ["Mibit", 1024n ** 2n],
        ["Gibit", 1024n ** 3n],
        ["Tibit", 1024n ** 4n],
    ],
};

// unit -> exact number of bits. Byte units are 8 bits; the k prefixes are
// decimal (kB, kbit) or binary (KiB, Kibit) exactly as their case says.
const UNIT_BITS = Object.fromEntries(
    [...BYTE_LADDERS.decimal, ...BYTE_LADDERS.binary]
        .map(([unit, bits]) => [unit, bits])
        .concat(
            [...BIT_LADDERS.decimal, ...BIT_LADDERS.binary].map(
                ([unit, bits]) => [unit, bits],
            ),
        ),
);

// An exact decimal string always exists here: every ladder factor is
// 2^a * 5^b (1000^k or 1024^k scaled), so the division terminates.
function decimalString(numerator, denominator) {
    let n = numerator;
    if (n < 0n) n = -n;
    let k = 0;
    let d = denominator;
    while (d % 2n === 0n) {
        d /= 2n;
        k += 1;
    }
    while (d % 5n === 0n) {
        d /= 5n;
        k += 1;
    }
    if (d !== 1n)
        throw new Error("denominator is not 2^a*5^b; cannot be exact");
    // Scale so the division is exact, then place the decimal point.
    const digits = (n * 10n ** BigInt(k)) / denominator;
    let s = digits.toString().padStart(k + 1, "0");
    if (k > 0) {
        const point = s.length - k;
        s = `${s.slice(0, point)}.${s.slice(point)}`.replace(/\.?0+$/, "");
    }
    return s;
}

function view(bits, ladder) {
    const sign = bits < 0n ? "-" : "";
    const magnitude = bits < 0n ? -bits : bits;
    // Largest unit that fits, else the smallest unit ("0 B", "3 bit").
    let chosen = ladder[0];
    for (const entry of ladder) if (entry[1] <= magnitude) chosen = entry;
    return `${sign}${decimalString(magnitude, chosen[1])} ${chosen[0]}`;
}

function views(bits) {
    // Byte ladders always give an exact view: bits/8 terminates (8 = 2^3),
    // and the raw bit count is in the output, so nothing is lost.
    return {
        decimal: view(bits, BYTE_LADDERS.decimal),
        binary: view(bits, BYTE_LADDERS.binary),
    };
}

// Exact decimal string -> {n, d} BigInt pair. No float: "0.1" is exactly
// 1/10 here, where Number("0.1") is 0.1000000000000000055511151231257827.
function parseValue(body) {
    let negative = false;
    let rest = body;
    if (rest.startsWith("-")) {
        negative = true;
        rest = rest.slice(1);
    } else if (rest.startsWith("+")) {
        rest = rest.slice(1);
    }
    const parts = rest.split(".");
    if (parts.length > 2) throw new Error("more than one decimal point.");
    const [whole, frac = ""] = parts;
    if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac))
        throw new Error("is not a decimal number.");
    if (whole === "" && frac === "") throw new Error("has no digits.");

    const denominator = 10n ** BigInt(frac.length);
    const magnitude =
        (whole === "" ? 0n : BigInt(whole)) * denominator +
        (frac === "" ? 0n : BigInt(frac));
    return { numerator: negative ? -magnitude : magnitude, denominator };
}

export const byteTools = [
    [
        "format_bytes",
        "Convert byte and bit amounts between exact bytes and human-readable units, with no floating point. Solves the kB (1000 B) vs KiB (1024 B) mix-up by always returning both standards side by side: format_bytes(bytes: '1536') gives binary '1.5 KiB' and decimal '1.536 kB'. Also runs in reverse: value '1.5' with unit 'GiB' comes back as exactly 1610612736 bytes, carried as BigInt, so sizes like '2 MB' stay exact (2000000, and 1.9073486328125 MiB) instead of drifting through a float. Byte units: B, kB, MB, GB, TB, PB, EB (decimal, x1000) and KiB, MiB, GiB, TiB, PiB, EiB (binary, x1024); bit units: bit, kbit, Mbit, Gbit, Tbit and Kibit, Mibit, Gibit, Tibit. Give exactly one of bytes, or value together with unit; an amount that does not resolve to a whole number of bits, like 0.5 bit, is rejected rather than rounded.",
        {
            bytes: z
                .string()
                .regex(/^-?\d+$/)
                .max(40)
                .optional()
                .describe(
                    "A whole number of bytes to format, for example '1536'.",
                ),
            value: z
                .string()
                .regex(/^[+-]?\d+(\.\d+)?$/)
                .max(40)
                .optional()
                .describe(
                    "A decimal amount, for example '1.5'; pair it with unit.",
                ),
            unit: z
                .string()
                .max(10)
                .optional()
                .describe(
                    "One of B, kB, MB, GB, TB, PB, EB, KiB, MiB, GiB, TiB, PiB, EiB, bit, kbit, Mbit, Gbit, Tbit, Kibit, Mibit, Gibit, Tibit.",
                ),
        },
        ({ bytes, value, unit }) => {
            const hasBytes = bytes !== undefined;
            const hasValue = value !== undefined || unit !== undefined;
            if (hasBytes && hasValue)
                throw new Error(
                    "Give either bytes, or value together with unit — not both forms.",
                );
            if (!hasBytes && !hasValue)
                throw new Error(
                    "Give either bytes ('1536') or a value and unit ('1.5', 'GiB').",
                );

            let bits;
            let result;
            if (hasBytes) {
                bits = BigInt(bytes) * 8n;
                result = { bytes, bits: bits.toString(), ...views(bits) };
            } else {
                if (value === undefined || unit === undefined)
                    throw new Error(
                        "value and unit go together; one is missing.",
                    );
                if (!(unit in UNIT_BITS))
                    throw new Error(
                        `unit ${JSON.stringify(unit)} is not a known byte or bit unit. Valid units: ${Object.keys(UNIT_BITS).join(", ")}.`,
                    );
                const { numerator, denominator } = parseValue(value);
                const full = numerator * UNIT_BITS[unit];
                if (full % denominator !== 0n)
                    throw new Error(
                        `${value} ${unit} does not come out to a whole number of bits; nothing is rounded.`,
                    );
                bits = full / denominator;
                result = { value, unit, ...views(bits) };
                if (bits % 8n === 0n) result.bytes = (bits / 8n).toString();
                result.bits = bits.toString();
            }
            return result;
        },
    ],
];
