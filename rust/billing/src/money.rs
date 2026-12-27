use rust_decimal::{Decimal, RoundingStrategy};

/// The smallest billable US-dollar increment is 1e-8.
pub const POLLEN_BILLING_PRECISION: u32 = 8;

/// Round a ledger amount using the same midpoint direction as JavaScript's
/// `Math.round`: exact halves go toward positive infinity. Decimal arithmetic
/// avoids introducing another binary floating-point rounding step.
pub fn round_ledger(amount: Decimal) -> Decimal {
    let strategy = if amount.is_sign_negative() {
        // For negative halves, toward zero is toward positive infinity.
        RoundingStrategy::MidpointTowardZero
    } else {
        RoundingStrategy::MidpointAwayFromZero
    };
    let rounded = amount.round_dp_with_strategy(POLLEN_BILLING_PRECISION, strategy);
    if rounded.is_zero() {
        Decimal::ZERO
    } else {
        rounded
    }
}
