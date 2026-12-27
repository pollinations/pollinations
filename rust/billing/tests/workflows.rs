use pollinations_billing::*;
use rust_decimal::Decimal;

fn d(value: &str) -> Decimal {
    value.parse().expect("valid test decimal")
}

fn user(id: &str, tier: Option<Decimal>, pack: Option<Decimal>) -> UserRecord {
    let mut user = UserRecord::new(id);
    user.tier_balance = tier;
    user.pack_balance = pack;
    user
}

fn deduction_input() -> BalanceDeductionInput {
    BalanceDeductionInput {
        is_billed_usage: true,
        total_price: Some(d("2")),
        user_id: Some("payer".to_owned()),
        api_key_id: None,
        api_key_pollen_balance: None,
        byop_client_key_id: None,
        byop_client: None,
        model_paid_only: false,
        quest_pollen_only: false,
        community_model_reward: None,
        wallet_hold_id: None,
        now: 100,
    }
}

fn markup_client(owner: &str) -> ByopClientMarkupFields {
    ByopClientMarkupFields {
        user_id: Some(owner.to_owned()),
        prefix: Some("pk".to_owned()),
        enabled: Some(true),
        expires_at: None,
        earnings_enabled: Some(true),
    }
}

#[test]
fn internal_refills_create_claimed_rewards_once() {
    let plan = internal_refill_plan(&UserBalance::new(d("5"), d("15")));
    assert_eq!(plan.len(), 1);
    assert_eq!(plan[0].bucket, BalanceBucket::Tier);
    assert_eq!(plan[0].amount, d("95"));

    let mut db = InMemoryBilling::new();
    db.insert_user(user(
        INTERNAL_AUTOMATION_USER_ID,
        Some(d("5")),
        Some(d("5")),
    ));
    let balance = get_funded_user_balance(&mut db, INTERNAL_AUTOMATION_USER_ID, 1_234).unwrap();
    assert_eq!(balance.tier_balance, d("100"));
    assert_eq!(balance.pack_balance, d("20"));

    let rewards: Vec<_> = db.rewards().cloned().collect();
    assert_eq!(rewards.len(), 2);
    for reward in &rewards {
        assert_eq!(reward.earned_at, 1_234);
        assert_eq!(reward.claimed_at, Some(1_234));
        assert!(reward.quest_id.is_none());
        assert!(reward.idempotency_key.starts_with("internal-automation:"));
    }
    let tier_reward = rewards
        .iter()
        .find(|reward| reward.balance_bucket == BalanceBucket::Tier)
        .unwrap();
    assert_eq!(tier_reward.pollen_amount, d("95"));
    assert_eq!(tier_reward.title, "Internal automation Quest credit");
    let pack_reward = rewards
        .iter()
        .find(|reward| reward.balance_bucket == BalanceBucket::Pack)
        .unwrap();
    assert_eq!(pack_reward.pollen_amount, d("15"));
    assert_eq!(pack_reward.title, "Internal automation Paid credit");

    get_funded_user_balance(&mut db, INTERNAL_AUTOMATION_USER_ID, 1_235).unwrap();
    assert_eq!(db.rewards().count(), 2);

    db.insert_user(user("ordinary", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    let ordinary = get_funded_user_balance(&mut db, "ordinary", 1_236).unwrap();
    assert_eq!(ordinary, UserBalance::default());
    assert_eq!(db.rewards().count(), 2);

    let legacy_key = "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz";
    assert!(is_legacy_api_key(
        Some(INTERNAL_AUTOMATION_USER_ID),
        Some(legacy_key)
    ));
    assert!(may_overdraw(
        Some(INTERNAL_AUTOMATION_USER_ID),
        Some(legacy_key),
        "lykon/dreamshaper-8-lcm"
    ));
    assert!(!may_overdraw(
        Some(INTERNAL_AUTOMATION_USER_ID),
        Some(legacy_key),
        "another-model"
    ));
    assert!(!may_overdraw(
        Some("other"),
        Some(legacy_key),
        "lykon/dreamshaper-8-lcm"
    ));
}

#[test]
fn transaction_restores_mock_state_on_error() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("u", Some(d("10")), Some(Decimal::ZERO)));
    let result: Result<()> = db.transaction(|db| {
        db.credit_user_balance("u", BalanceBucket::Tier, d("5"))?;
        Err(BillingError::Persistence("boom".to_owned()))
    });
    assert!(result.is_err());
    assert_eq!(db.user("u").unwrap().tier_balance, Some(d("10")));
}

#[test]
fn auto_top_up_pack_fee_threshold_and_notice_calculations() {
    let pack = get_pollen_pack_by_amount(Some(d("20"))).unwrap();
    assert_eq!(pack.key, PollenPackKey::P20);
    assert!(get_pollen_pack_by_amount(None).is_none());
    assert!(get_pollen_pack_by_amount(Some(d("7"))).is_none());
    assert!(!is_valid_auto_top_up_amount(d("2")));
    assert!(is_valid_auto_top_up_amount(d("5")));
    assert!(is_valid_auto_top_up_amount(d("100")));
    assert!(!is_valid_auto_top_up_amount(d("101")));
    assert_eq!(auto_top_up_amount_or_default(None), d("20"));

    assert_eq!(calculate_service_fee_cents(0), 0);
    assert_eq!(calculate_service_fee_cents(-100), 0);
    assert_eq!(calculate_service_fee_cents(500), 48);
    assert_eq!(calculate_service_fee_cents(1_000), 65);
    assert_eq!(pollen_pack_amount_cents(pack), 2_000);
    assert_eq!(expected_auto_top_up_minimum_cents(pack), 2_100);

    assert_eq!(
        auto_top_up_skip_reason(true, false, None, None),
        Some(AutoTopUpSkipReason::AccountRestricted)
    );
    assert_eq!(
        auto_top_up_skip_reason(false, false, None, None),
        Some(AutoTopUpSkipReason::AutoTopUpDisabled)
    );
    assert_eq!(
        auto_top_up_skip_reason(false, true, Some(d("5.01")), Some(d("20"))),
        Some(AutoTopUpSkipReason::PaidBalanceAboveThreshold)
    );
    assert_eq!(
        auto_top_up_skip_reason(false, true, Some(d("5")), Some(d("7"))),
        Some(AutoTopUpSkipReason::PackInvalid)
    );
    assert_eq!(
        auto_top_up_skip_reason(false, true, Some(d("5")), Some(d("20"))),
        None
    );

    assert!(running_low_notice_needed(
        Some(d("1")),
        Some(d("10")),
        false,
        false
    ));
    assert!(!running_low_notice_needed(
        Some(d("2")),
        Some(d("10")),
        false,
        false
    ));
    assert!(!running_low_notice_needed(Some(d("1")), None, false, false));
    assert!(!running_low_notice_needed(
        Some(d("1")),
        Some(d("10")),
        true,
        false
    ));
}

#[test]
fn deduction_workflow_debits_then_adjusts_key_and_credits() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("payer", Some(d("10")), Some(d("5"))));
    db.insert_user(user("dev", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    db.insert_user(user("owner", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    let mut key = ApiKeyRecord::new("key", "payer");
    key.pollen_balance = Some(d("8"));
    db.insert_api_key(key);

    let input = BalanceDeductionInput {
        api_key_id: Some("key".to_owned()),
        api_key_pollen_balance: Some(d("8")),
        byop_client_key_id: Some("client".to_owned()),
        byop_client: Some(markup_client("dev")),
        community_model_reward: Some(CommunityModelRewardInput {
            user_id: "owner".to_owned(),
            reward_rate: d("0.1"),
            base_price: Some(d("2")),
        }),
        ..deduction_input()
    };
    let result = handle_balance_deduction(&mut db, input).unwrap();
    assert_eq!(result.billed_price, d("2.5"));
    assert_eq!(result.payer_bucket, Some(BalanceBucket::Tier));
    assert!(result.markup.is_some());
    assert!(result.community_model_reward.is_some());
    assert_eq!(db.user("payer").unwrap().tier_balance, Some(d("7.5")));
    assert_eq!(db.user("dev").unwrap().tier_balance, Some(d("0.5")));
    assert_eq!(db.user("owner").unwrap().tier_balance, Some(d("0.2")));
    assert_eq!(db.api_key("key").unwrap().pollen_balance, Some(d("5.5")));
}

#[test]
fn deduction_workflow_suppresses_credits_after_overdraft() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("payer", Some(Decimal::ZERO), Some(d("1"))));
    db.insert_user(user("dev", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    db.insert_user(user("owner", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    let mut key = ApiKeyRecord::new("key", "payer");
    key.pollen_balance = Some(d("8"));
    db.insert_api_key(key);

    let input = BalanceDeductionInput {
        api_key_id: Some("key".to_owned()),
        api_key_pollen_balance: Some(d("8")),
        byop_client_key_id: Some("client".to_owned()),
        byop_client: Some(markup_client("dev")),
        community_model_reward: Some(CommunityModelRewardInput {
            user_id: "owner".to_owned(),
            reward_rate: d("0.1"),
            base_price: Some(d("2")),
        }),
        ..deduction_input()
    };
    let result = handle_balance_deduction(&mut db, input).unwrap();
    assert_eq!(result.payer_bucket, Some(BalanceBucket::Pack));
    assert_eq!(result.billed_price, d("2.5"));
    assert!(result.markup.is_none());
    assert!(result.community_model_reward.is_none());
    assert_eq!(db.user("payer").unwrap().pack_balance, Some(d("-1.5")));
    assert_eq!(db.user("dev").unwrap().tier_balance, Some(Decimal::ZERO));
    assert_eq!(db.user("owner").unwrap().tier_balance, Some(Decimal::ZERO));
    assert_eq!(db.api_key("key").unwrap().pollen_balance, Some(d("5.5")));
}

#[test]
fn held_deduction_replay_does_not_debit_or_credit_twice() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("payer", Some(d("10")), Some(Decimal::ZERO)));
    db.insert_user(user("dev", Some(Decimal::ZERO), Some(Decimal::ZERO)));
    let hold = WalletHoldInput {
        id: "hold".to_owned(),
        user_id: "payer".to_owned(),
        bucket: BalanceBucket::Tier,
        amount: d("3"),
    };
    assert!(db.reserve_wallet_hold(&hold, 100).unwrap());
    let input = BalanceDeductionInput {
        byop_client_key_id: Some("client".to_owned()),
        byop_client: Some(markup_client("dev")),
        wallet_hold_id: Some("hold".to_owned()),
        ..deduction_input()
    };

    let first = handle_balance_deduction(&mut db, input.clone()).unwrap();
    assert_eq!(first.billed_price, d("2.5"));
    assert_eq!(db.user("payer").unwrap().tier_balance, Some(d("7.5")));
    assert_eq!(db.user("dev").unwrap().tier_balance, Some(d("0.5")));
    assert!(db.hold("hold").is_none());

    let replay = handle_balance_deduction(&mut db, input).unwrap();
    assert_eq!(replay, BalanceDeductionResult::empty());
    assert_eq!(db.user("payer").unwrap().tier_balance, Some(d("7.5")));
    assert_eq!(db.user("dev").unwrap().tier_balance, Some(d("0.5")));
}
