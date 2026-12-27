use crate::billing::{
    AUTO_TOP_UP_PACK_MAX_USD, AUTO_TOP_UP_PACK_MIN_USD, AUTO_TOP_UP_THRESHOLD_POLLEN,
    LOW_BALANCE_SHARE,
};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;

pub const DEFAULT_AUTO_TOP_UP_AMOUNT_USD: Decimal = Decimal::from_parts(20, 0, 0, false, 0);
pub const SERVICE_FEE_RATE_BPS: u32 = 350;
pub const SERVICE_FEE_FIXED_CENTS: i64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollenPackKey {
    P2,
    P5,
    P10,
    P20,
    P50,
    P100,
}

impl PollenPackKey {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::P2 => "p2",
            Self::P5 => "p5",
            Self::P10 => "p10",
            Self::P20 => "p20",
            Self::P50 => "p50",
            Self::P100 => "p100",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PollenPack {
    pub key: PollenPackKey,
    pub amount_usd: Decimal,
}

pub static POLLEN_PACKS: [PollenPack; 6] = [
    PollenPack {
        key: PollenPackKey::P2,
        amount_usd: Decimal::from_parts(2, 0, 0, false, 0),
    },
    PollenPack {
        key: PollenPackKey::P5,
        amount_usd: Decimal::from_parts(5, 0, 0, false, 0),
    },
    PollenPack {
        key: PollenPackKey::P10,
        amount_usd: Decimal::from_parts(10, 0, 0, false, 0),
    },
    PollenPack {
        key: PollenPackKey::P20,
        amount_usd: Decimal::from_parts(20, 0, 0, false, 0),
    },
    PollenPack {
        key: PollenPackKey::P50,
        amount_usd: Decimal::from_parts(50, 0, 0, false, 0),
    },
    PollenPack {
        key: PollenPackKey::P100,
        amount_usd: Decimal::from_parts(100, 0, 0, false, 0),
    },
];

pub fn get_pollen_pack_by_key(key: &str) -> Option<&'static PollenPack> {
    POLLEN_PACKS.iter().find(|pack| pack.key.as_str() == key)
}

/// Amount lookup is intentionally limited to the auto-top-up enrollment path.
pub fn get_pollen_pack_by_amount(amount_usd: Option<Decimal>) -> Option<&'static PollenPack> {
    let amount_usd = amount_usd?;
    POLLEN_PACKS
        .iter()
        .find(|pack| pack.amount_usd == amount_usd)
}

pub fn is_valid_auto_top_up_pack(pack: &PollenPack) -> bool {
    pack.amount_usd >= AUTO_TOP_UP_PACK_MIN_USD && pack.amount_usd <= AUTO_TOP_UP_PACK_MAX_USD
}

pub fn is_valid_auto_top_up_amount(amount_usd: Decimal) -> bool {
    get_pollen_pack_by_amount(Some(amount_usd)).is_some_and(is_valid_auto_top_up_pack)
}

pub fn auto_top_up_amount_or_default(amount_usd: Option<Decimal>) -> Decimal {
    amount_usd.unwrap_or(DEFAULT_AUTO_TOP_UP_AMOUNT_USD)
}

/// Integer-cent fee calculation: 3.5% plus 30 cents, rounded upward.
pub fn calculate_service_fee_cents(pack_amount_cents: i64) -> i64 {
    if pack_amount_cents <= 0 {
        return 0;
    }
    let cents = pack_amount_cents as i128;
    let fee =
        (cents * SERVICE_FEE_RATE_BPS as i128 + 9_999) / 10_000 + SERVICE_FEE_FIXED_CENTS as i128;
    fee as i64
}

pub fn pollen_pack_amount_cents(pack: &PollenPack) -> i64 {
    (pack.amount_usd * Decimal::from(100))
        .to_i64()
        .expect("catalog pack amounts are whole cents")
}

pub fn expected_auto_top_up_minimum_cents(pack: &PollenPack) -> i64 {
    let pack_cents = pollen_pack_amount_cents(pack);
    pack_cents + calculate_service_fee_cents(pack_cents)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoTopUpSkipReason {
    AccountRestricted,
    AutoTopUpDisabled,
    PaidBalanceAboveThreshold,
    PackInvalid,
}

/// Pure preflight for the runtime-independent part of processAutoTopUpForUser.
/// Stripe invoice creation and attempt reconciliation are deliberately excluded.
pub fn auto_top_up_skip_reason(
    account_restricted: bool,
    enabled: bool,
    pack_balance: Option<Decimal>,
    pack_amount_usd: Option<Decimal>,
) -> Option<AutoTopUpSkipReason> {
    if account_restricted {
        return Some(AutoTopUpSkipReason::AccountRestricted);
    }
    if !enabled {
        return Some(AutoTopUpSkipReason::AutoTopUpDisabled);
    }
    if pack_balance.unwrap_or(Decimal::ZERO) > AUTO_TOP_UP_THRESHOLD_POLLEN {
        return Some(AutoTopUpSkipReason::PaidBalanceAboveThreshold);
    }
    if get_pollen_pack_by_amount(pack_amount_usd).is_none() {
        return Some(AutoTopUpSkipReason::PackInvalid);
    }
    None
}

/// The database claim condition for the one-per-pack running-low notice.
pub fn running_low_notice_needed(
    pack_balance: Option<Decimal>,
    last_pack_pollen: Option<Decimal>,
    already_notified: bool,
    unsubscribed: bool,
) -> bool {
    if already_notified || unsubscribed {
        return false;
    }
    let Some(last_pack_pollen) = last_pack_pollen else {
        return false;
    };
    pack_balance.unwrap_or(Decimal::ZERO) < LOW_BALANCE_SHARE * last_pack_pollen
}
