const HALF_PRICE_END = Date.parse("2026-12-17T00:00:00Z");
const QUARTER_OFF_END = Date.parse("2027-01-01T00:00:00Z");

export function flux31FastCost(
    listPrice: number,
    provider: "bfl" | "openrouter" = "bfl",
) {
    return {
        get completionImageTokens() {
            const now = Date.now();
            // The provider publishes dates. The receipt controls settlement.
            const launchFactor =
                now < HALF_PRICE_END
                    ? 0.5
                    : provider === "bfl" && now < QUARTER_OFF_END
                      ? 0.75
                      : 1;
            return (
                listPrice *
                launchFactor *
                (provider === "openrouter" ? 1.055 : 1)
            );
        },
    };
}
