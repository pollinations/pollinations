/**
 * A USD amount: cents from $1, up to four
 * decimals below it, compact from $100,000. Rounds toward zero, so a balance
 * is never overstated. Pass `maxFractionDigits` to show more decimals when
 * inspecting an exact balance.
 */
export function formatUsd(pollen: number, maxFractionDigits?: number): string {
    const abs = Math.abs(pollen);
    return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        notation:
            maxFractionDigits === undefined && abs >= 100_000
                ? "compact"
                : "standard",
        maximumFractionDigits: maxFractionDigits ?? (abs >= 1 ? 2 : 4),
        roundingMode: "trunc",
    }).format(pollen);
}
