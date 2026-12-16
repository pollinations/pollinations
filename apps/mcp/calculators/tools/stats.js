import { z } from "zod";

// Percentiles use linear interpolation between the two closest ranks, the same method as
// Excel's PERCENTILE.INC and NumPy's default (R-7). The method matters: nearest-rank would
// return an observed value only, and agents comparing against a spreadsheet would disagree.
function percentile(sorted, p) {
    const rank = (p / 100) * (sorted.length - 1);
    const low = Math.floor(rank);
    const high = Math.ceil(rank);
    if (low === high) return sorted[low];
    return sorted[low] + (rank - low) * (sorted[high] - sorted[low]);
}

// Neumaier summation (an improvement on Kahan): keeps full precision while adding many
// values, so [1e16, 1, -1e16] sums to 1 rather than 0, and the running error never
// silently swallows the small terms.
function sum(values) {
    let total = 0;
    let compensation = 0;
    for (const value of values) {
        const t = total + value;
        if (Math.abs(total) >= Math.abs(value))
            compensation += total - t + value;
        else compensation += value - t + total;
        total = t;
    }
    return total + compensation;
}

function mean(values) {
    return sum(values) / values.length;
}

// Standard deviation, computed on scaled deviations.
//
// Squaring tiny deviations underflows: (1e-300 - 1.5e-300)**2 is 0 in float64, so a plain
// two-pass variance reports a spread of 0 for values that plainly differ. Multiplying back
// a squared scale does not help either, because 4e-600 is 0 as well. Normalizing offsets
// before squaring keeps the squares in range, and one multiplication by the
// scale at the very end — after the square root — keeps the result in range.
function standardDeviation(values, sample) {
    // n - 1 for a sample, n for a population. With a single value a sample deviation is
    // undefined rather than zero, so the result is null and the caller sees the difference.
    const divisor = sample ? values.length - 1 : values.length;
    if (divisor <= 0) return null;
    // Identical values have no spread. Checked directly, because the rounded mean of
    // [1e170, 1e170] can differ from 1e170 and invent a deviation that overflows when squared.
    if (values.every((value) => value === values[0])) return 0;
    // Center before taking the mean: a rounded absolute mean can lose the
    // entire spread when the values share a large offset.
    const origin = values[0];
    let scale = 0;
    for (const value of values)
        scale = Math.max(scale, Math.abs(value - origin));
    const normalized = values.map((value) => (value - origin) / scale);
    const average = mean(normalized);
    let total = 0;
    for (const value of normalized) total += (value - average) ** 2;
    return Math.sqrt(total / divisor) * scale;
}

// The most frequent values, ascending. Empty when every value occurs once, because then no
// value is more typical than another.
function modes(values) {
    const counts = new Map();
    let top = 0;
    for (const value of values) {
        const count = (counts.get(value) ?? 0) + 1;
        counts.set(value, count);
        if (count > top) top = count;
    }
    if (top === 1 && values.length > 1) return [];
    return [...counts]
        .filter(([, count]) => count === top)
        .map(([value]) => value)
        .sort((a, b) => a - b);
}

// JSON.stringify(Infinity) is null, which an agent cannot tell from a missing field, so a
// result that overflows is refused instead.
function finite(label, value) {
    if (value !== null && !Number.isFinite(value))
        throw new Error(`the sample's ${label} is out of range: ${value}.`);
    return value;
}

// Cutting to a fixed number of decimals collapses small magnitudes: [1e-7, 3e-7] would
// report a mean, median and spread of 0. Significant digits keep every scale readable.
function round(value) {
    return Number.isFinite(value) ? Number(value.toPrecision(12)) : value;
}

export const statsTools = [
    [
        "summarize_numbers",
        "Descriptive statistics for a list of numbers: count, sum, mean, median, mode, min, max, range, population and sample variance and standard deviation, quartiles with the interquartile range, and Tukey outliers outside 1.5×IQR. Percentiles use linear interpolation (Excel PERCENTILE.INC / NumPy default).",
        {
            numbers: z
                .array(z.number())
                .min(1)
                .max(100000)
                .describe("The sample. Every value must be a finite number."),
            percentiles: z
                .array(z.number().min(0).max(100))
                .max(21)
                .optional()
                .describe(
                    "Extra percentiles to return, 0–100, at most 21. 25, 50 and 75 are always reported as the quartiles.",
                ),
        },
        ({ numbers, percentiles }) => {
            // Infinity or NaN anywhere means the result would not survive JSON anyway
            // (JSON.stringify(Infinity) is null), and an agent reading null cannot tell
            // that from a missing field. Failing loudly is the useful answer.
            const total = sum(numbers);
            if (!Number.isFinite(total))
                throw new Error(
                    `the sample's magnitude is out of range: the sum is ${total}.`,
                );
            const sorted = [...numbers].sort((a, b) => a - b);
            // max - min can overflow to Infinity even when the sum is finite, and the
            // percentiles and quartiles interpolate across that same gap. Refuse rather
            // than return the JSON null the caller cannot tell from a missing field.
            const spread = sorted[sorted.length - 1] - sorted[0];
            if (!Number.isFinite(spread))
                throw new Error(
                    `the sample's spread is out of range: max - min is ${spread}.`,
                );
            const sampleDeviation = finite(
                "standard deviation",
                standardDeviation(numbers, true),
            );
            const populationDeviation = standardDeviation(numbers, false);
            const q1 = percentile(sorted, 25);
            const q3 = percentile(sorted, 75);
            const iqr = q3 - q1;
            // The fences reach 1.5 IQR past the quartiles, so they can overflow even when
            // the spread itself fits: [-8e307, -8e307, 8e307, 8e307].
            const lower = finite("lower fence", q1 - 1.5 * iqr);
            const upper = finite("upper fence", q3 + 1.5 * iqr);

            return {
                count: numbers.length,
                sum: round(total),
                mean: round(mean(numbers)),
                median: round(percentile(sorted, 50)),
                mode: modes(numbers),
                min: sorted[0],
                max: sorted[sorted.length - 1],
                range: round(spread),
                // null, not 0, when a sample of one cannot have a spread.
                standard_deviation:
                    sampleDeviation === null ? null : round(sampleDeviation),
                standard_deviation_population: round(populationDeviation),
                variance:
                    sampleDeviation === null
                        ? null
                        : round(finite("variance", sampleDeviation ** 2)),
                variance_population: round(
                    finite("variance", populationDeviation ** 2),
                ),
                quartiles: { q1: round(q1), q3: round(q3) },
                interquartile_range: round(iqr),
                outliers: {
                    rule: "1.5 × IQR (Tukey)",
                    lower_fence: round(lower),
                    upper_fence: round(upper),
                    values: numbers.filter(
                        (value) => value < lower || value > upper,
                    ),
                },
                percentiles: Object.fromEntries(
                    (percentiles ?? []).map((p) => [
                        p,
                        round(percentile(sorted, p)),
                    ]),
                ),
            };
        },
    ],
];
