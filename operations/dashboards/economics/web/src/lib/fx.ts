import type { Data } from "../types";

// Monthly average EUR→USD (ECB reference rates). Append one line when a new
// month starts. 2025 months are needed because the credit and prepaid-coverage
// lenses read pre-window rows.
// Source: https://data-api.ecb.europa.eu/service/data/EXR/M.USD.EUR.SP00.A
// Verified through October 2026; rounded to four decimal places.
const FX_EUR_USD: Record<string, number> = {
    "2025-01": 1.0354,
    "2025-02": 1.0413,
    "2025-03": 1.0807,
    "2025-04": 1.1214,
    "2025-05": 1.1278,
    "2025-06": 1.1516,
    "2025-07": 1.1677,
    "2025-08": 1.1631,
    "2025-09": 1.1732,
    "2025-10": 1.163,
    "2025-11": 1.156,
    "2025-12": 1.1709,
    "2026-01": 1.1738,
    "2026-02": 1.1824,
    "2026-03": 1.1558,
    "2026-04": 1.1706,
    "2026-05": 1.1673,
    "2026-06": 1.1518,
    "2026-07": 1.1417,
    "2026-08": 1.1593,
    "2026-09": 1.1513,
    "2026-10": 1.1202,
};

// CAD→USD cross-rate: ECB monthly USD/EUR divided by monthly CAD/EUR,
// rounded to four decimals. Append a reviewed rate when another month is needed.
// CAD source: https://data-api.ecb.europa.eu/service/data/EXR/M.CAD.EUR.SP00.A
const FX_CAD_USD: Record<string, number> = {
    "2025-05": 0.7208,
    "2025-06": 0.731,
};

const FX_TABLES: Record<string, Record<string, number>> = {
    EUR: FX_EUR_USD,
    CAD: FX_CAD_USD,
};

export function canConvertToUsd(currency: string): boolean {
    return ["EUR", "CAD", "USD", "POLLEN", ""].includes(
        String(currency ?? "").toUpperCase(),
    );
}

// A past month with no table rate is a missing append — throw so it surfaces
// instead of bending every margin. Future months cannot have a published
// rate yet, so forecasts convert at the latest known rate; those months are
// surfaced by the monthly Audit via fxEstimatedMonths.
function tableRate(currency: string, month: string): number {
    const table = FX_TABLES[currency];
    const rate = table[month];
    if (rate != null) return rate;
    const latest = Object.keys(table).sort().at(-1) as string;
    if (month > latest) return table[latest];
    throw new Error(
        `Missing ${currency}→USD rate for ${month} — append it to FX_${currency}_USD in lib/fx.ts`,
    );
}

// Months with EUR/CAD rows converting at the estimated (latest known) rate.
export function fxEstimatedMonths(data: Data): string[] {
    const months = new Set<string>();
    const check = (currency: string, period: string) => {
        const table = FX_TABLES[currency.toUpperCase()];
        if (!table) return;
        const month = period.slice(0, 7);
        if (table[month] == null) months.add(month);
    };
    for (const row of data.opTransactions ?? []) check(row.currency, row.date);
    for (const row of data.vendorLedger ?? []) check(row.currency, row.start);
    for (const row of data.opPollen ?? []) check(row.currency, row.month);
    for (const row of data.stripeSales ?? []) check(row.currency, row.month);
    return [...months].sort();
}

// period may be "YYYY-MM" or a full "YYYY-MM-DD" date; only the month is used.
// API credit is denominated in USD. A blank currency only ever accompanies a 0
// amount (the missing leg of a transaction).
export function toUsd(
    amount: number,
    currency: string,
    period: string,
): number {
    const normalizedCurrency = String(currency ?? "").toUpperCase();
    switch (normalizedCurrency) {
        case "EUR":
        case "CAD":
            return (
                amount * tableRate(currency.toUpperCase(), period.slice(0, 7))
            );
        case "USD":
        case "POLLEN":
            return amount;
        case "":
            if (amount === 0) return 0;
            throw new Error("Missing currency for non-zero amount");
        default:
            throw new Error(`Unknown currency: ${currency}`);
    }
}
