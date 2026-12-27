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

fn hold_input(id: &str, user_id: &str, bucket: BalanceBucket, amount: Decimal) -> WalletHoldInput {
    WalletHoldInput {
        id: id.to_owned(),
        user_id: user_id.to_owned(),
        bucket,
        amount,
    }
}

fn reward_input(key: &str, amount: Decimal) -> RecordRewardInput {
    RecordRewardInput {
        idempotency_key: key.to_owned(),
        user_id: "u".to_owned(),
        amount,
        bucket: BalanceBucket::Pack,
        quest_id: Some("quest:one".to_owned()),
        title: "One".to_owned(),
        url: None,
    }
}

#[test]
fn ledger_rounding_uses_decimal_javascript_midpoints() {
    assert_eq!(round_ledger(d("0.000000005")), d("0.00000001"));
    assert_eq!(round_ledger(d("0.000000015")), d("0.00000002"));
    assert_eq!(round_ledger(d("-0.000000005")), Decimal::ZERO);
    assert_eq!(round_ledger(d("-0.000000015")), d("-0.00000001"));
    assert_eq!(round_ledger(d("1.234567895")), d("1.23456790"));
    assert_eq!(round_ledger(d("-1.234567895")), d("-1.23456789"));
    assert!(!round_ledger(d("-0.000000001")).is_sign_negative());
}

#[test]
fn null_and_omitted_wallet_fields_stay_distinct() {
    let row = user("u", None, None);
    let balance = user_balance_from_record(Some(&row));
    assert_eq!(balance, UserBalance::default());
    assert_eq!(balance.quest_pollen_restricted, None);

    let mut input = AuthenticatedUserBalance::new("u");
    assert_eq!(balance_from_authenticated_user(&input), None);
    input.tier_balance = Field::Null;
    input.pack_balance = Field::Value(d("2"));
    input.quest_pollen_restricted = Field::Null;
    let balance = balance_from_authenticated_user(&input).expect("complete input");
    assert_eq!(balance.tier_balance, Decimal::ZERO);
    assert_eq!(balance.pack_balance, d("2"));
    assert_eq!(balance.quest_pollen_restricted, Some(false));

    input.tier_balance = Field::Omitted;
    assert_eq!(balance_from_authenticated_user(&input), None);

    let schema = pollinations_billing::schema::BILLING_SCHEMA_SQL;
    assert!(schema.contains("`tier_balance` real"));
    assert!(schema.contains("ON DELETE SET NULL"));
}

#[test]
fn balance_views_and_preflight_keep_paid_restrictions() {
    let balances = UserBalance::new(d("-1"), d("0.3"));
    assert_eq!(get_available_balance(&balances, false), d("0.3"));
    assert_eq!(get_available_balance(&balances, true), d("0.3"));

    let restricted = UserBalance {
        quest_pollen_restricted: Some(true),
        ..UserBalance::new(d("10"), d("0.5"))
    };
    assert_eq!(get_available_balance(&restricted, false), d("0.5"));
    assert!(!can_cover_estimated_charge(
        &restricted,
        d("1"),
        ChargeCheckOptions::default()
    ));

    let paid = UserBalance::new(d("0"), d("1"));
    assert!(can_cover_estimated_charge(
        &paid,
        d("1"),
        ChargeCheckOptions {
            paid_only: true,
            reserves_funds: true,
        }
    ));
    assert!(!can_cover_estimated_charge(
        &paid,
        d("1"),
        ChargeCheckOptions {
            paid_only: true,
            reserves_funds: false,
        }
    ));
}

#[test]
fn deduction_ladder_preserves_null_and_allows_quest_debt() {
    let mut row = user("u", Some(d("5")), None);
    let result = apply_deduction(&mut row, d("5"), DeductionOptions::default());
    assert_eq!(result.bucket, Some(BalanceBucket::Tier));
    assert_eq!(row.tier_balance, Some(Decimal::ZERO));
    assert_eq!(row.pack_balance, None);
    assert_eq!(result.post_deduction_balance, Some(Decimal::ZERO));

    let mut row = user("u", Some(d("5")), Some(d("2")));
    let result = apply_deduction(&mut row, d("6"), DeductionOptions::default());
    assert_eq!(result.bucket, Some(BalanceBucket::Pack));
    assert_eq!(row.tier_balance, Some(d("5")));
    assert_eq!(row.pack_balance, Some(d("-4")));

    let mut row = user("u", Some(Decimal::ZERO), Some(Decimal::ZERO));
    let result = apply_deduction(&mut row, d("3"), DeductionOptions::default());
    assert_eq!(result.bucket, Some(BalanceBucket::Tier));
    assert_eq!(row.tier_balance, Some(d("-3")));

    let mut row = user("u", Some(d("100")), Some(d("1")));
    let result = apply_deduction(
        &mut row,
        d("2"),
        DeductionOptions {
            paid_only: true,
            quest_only: false,
        },
    );
    assert_eq!(result.bucket, Some(BalanceBucket::Pack));
    assert_eq!(row.pack_balance, Some(d("-1")));

    let mut db = InMemoryBilling::new();
    let result = db
        .deduct_user_balance("missing", Decimal::ZERO, DeductionOptions::default())
        .unwrap();
    assert!(result.ok);
    assert_eq!(result.bucket, None);
}

#[test]
fn holds_share_funds_expire_and_honor_request_limit() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("u", Some(d("10")), Some(Decimal::ZERO)));
    let first = hold_input("h1", "u", BalanceBucket::Tier, d("6"));
    assert!(db.reserve_wallet_hold(&first, 1_000).unwrap());
    let second = hold_input("h2", "u", BalanceBucket::Tier, d("5"));
    assert!(!db.reserve_wallet_hold(&second, 1_000).unwrap());
    assert!(!db.reserve_wallet_hold(&second, 2_199).unwrap());
    assert!(db.reserve_wallet_hold(&second, 2_200).unwrap());

    let mut db = InMemoryBilling::new();
    db.insert_user(user("u", Some(d("100")), Some(Decimal::ZERO)));
    for index in 0..UNPAID_REQUESTS_AT_ONCE {
        let input = hold_input(&format!("h{index}"), "u", BalanceBucket::Tier, Decimal::ONE);
        assert!(db.reserve_wallet_hold(&input, 1_000).unwrap());
    }
    let sixth = hold_input("sixth", "u", BalanceBucket::Tier, Decimal::ONE);
    assert!(!db.reserve_wallet_hold(&sixth, 1_000).unwrap());
    assert!(db.at_request_limit("u", 1_000).unwrap());
    db.insert_pack_purchase(PackPurchase {
        user_id: "u".to_owned(),
        pollen_credited: d("2"),
    });
    assert!(db.reserve_wallet_hold(&sixth, 1_000).unwrap());

    let mut restricted = user("restricted", Some(d("10")), Some(Decimal::ZERO));
    restricted.quest_pollen_restricted = Some(true);
    db.insert_user(restricted);
    let quest_hold = hold_input("q", "restricted", BalanceBucket::Tier, Decimal::ONE);
    assert!(!db.reserve_wallet_hold(&quest_hold, 1_000).unwrap());
}

#[test]
fn hold_lifecycle_settles_wallet_and_key_once() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("u", Some(d("10")), Some(d("5"))));
    let mut key = ApiKeyRecord::new("key", "u");
    key.pollen_balance = Some(d("10"));
    db.insert_api_key(key);

    let input = hold_input("h", "u", BalanceBucket::Tier, d("4"));
    assert!(db.reserve_wallet_hold(&input, 100).unwrap());
    assert_eq!(
        db.reserve_key_hold("h", "key", d("3"), d("1"), 100)
            .unwrap(),
        Some(d("3"))
    );
    assert_eq!(
        db.key_budget_left("key", 100).unwrap(),
        Some(KeyBudgetLeft {
            budget: d("10"),
            left: d("7"),
        })
    );
    assert_eq!(
        db.move_wallet_hold_to_paid("u", "h", Some(d("2")), 100)
            .unwrap(),
        Some(d("4"))
    );
    let raised = hold_input("h", "u", BalanceBucket::Pack, d("5"));
    assert!(db.raise_wallet_hold(&raised, 200).unwrap());

    let settled = db.settle_wallet_hold("u", "h", d("6")).unwrap().unwrap();
    assert_eq!(settled.bucket, BalanceBucket::Pack);
    assert_eq!(settled.held, d("5"));
    assert_eq!(settled.pack_balance, Some(d("-1")));
    assert_eq!(db.api_key("key").unwrap().pollen_balance, Some(d("4")));
    assert!(db.hold("h").is_none());
    assert!(db.settle_wallet_hold("u", "h", d("6")).unwrap().is_none());
    assert_eq!(db.user("u").unwrap().pack_balance, Some(d("-1")));
}

#[test]
fn api_key_reservations_account_for_holds_and_null_budgets() {
    let mut db = InMemoryBilling::new();
    let mut key = ApiKeyRecord::new("key", "u");
    key.pollen_balance = Some(d("10"));
    db.insert_api_key(key);
    db.insert_api_key(ApiKeyRecord::new("unbudgeted", "u"));

    let reserved = db.reserve_api_key_balance("key", d("4"), 100).unwrap();
    assert!(reserved.ok);
    assert_eq!(reserved.reserved, d("4"));
    assert_eq!(db.api_key("key").unwrap().pollen_balance, Some(d("6")));
    assert!(!db.reserve_api_key_balance("key", d("7"), 100).unwrap().ok);
    assert!(db.adjust_api_key_balance("key", d("-2")).unwrap().ok);
    assert_eq!(db.api_key("key").unwrap().pollen_balance, Some(d("8")));
    assert!(
        !db.reserve_api_key_balance("unbudgeted", Decimal::ONE, 100)
            .unwrap()
            .ok
    );
    assert!(
        db.adjust_api_key_balance("missing", Decimal::ZERO)
            .unwrap()
            .ok
    );
}

#[test]
fn quest_budget_and_rewards_are_idempotent() {
    let mut db = InMemoryBilling::new();
    assert_eq!(
        db.reserve_quest_backup_spend(d("20"), "2026-01-01")
            .unwrap(),
        Some("2026-01-01".to_owned())
    );
    assert_eq!(
        db.reserve_quest_backup_spend(d("6"), "2026-01-01").unwrap(),
        None
    );
    assert_eq!(
        db.reserve_quest_backup_spend(d("-5"), "2026-01-01")
            .unwrap(),
        Some("2026-01-01".to_owned())
    );
    db.record_quest_backup_spend(d("2"), None, "2026-01-01")
        .unwrap();
    db.record_quest_backup_spend(Decimal::ZERO, None, "2026-01-01")
        .unwrap();
    assert_eq!(db.quest_backup_spend("2026-01-01").unwrap().amount, d("17"));

    let mut restricted = user("u", None, None);
    restricted.quest_pollen_restricted = Some(true);
    db.insert_user(restricted);
    let input = reward_input("reward:key", d("3"));
    let recorded = db.record_rewards(vec![input.clone(), input], 100).unwrap();
    assert_eq!(recorded.recorded, 1);
    let reward_id = recorded.reward_ids[0].clone();
    assert!(!db.claim_reward(&reward_id, "other", 101).unwrap().claimed);
    let claimed = db.claim_reward(&reward_id, "u", 101).unwrap();
    assert!(claimed.claimed);
    assert_eq!(claimed.new_balance, Some(d("3")));
    let repeated = db.claim_reward(&reward_id, "u", 102).unwrap();
    assert!(!repeated.claimed);
    assert_eq!(repeated.new_balance, None);
    assert_eq!(db.user("u").unwrap().pack_balance, Some(d("3")));

    let identity = RewardIdentity {
        github_id: Some(7),
        google_id: Some("google".to_owned()),
    };
    assert_eq!(
        reward_key("quest:one", &identity).unwrap(),
        "quest:quest:one:github:7"
    );
    assert!(reward_key("quest:one", &RewardIdentity::default()).is_err());
}

#[test]
fn markup_and_community_rewards_use_rounded_decimal_amounts() {
    assert_eq!(compute_dev_credit(d("0.03")), d("0.0075"));
    assert_eq!(with_byop_markup(d("0.03"), true), d("0.0375"));
    assert_eq!(with_byop_markup(d("-1"), false), Decimal::ZERO);

    let client = ByopClientMarkupFields {
        user_id: Some("owner".to_owned()),
        prefix: Some("pk".to_owned()),
        enabled: Some(true),
        expires_at: Some(101),
        earnings_enabled: Some(true),
    };
    assert!(byop_client_allows_markup(Some(&client), Some("payer"), 100));
    assert!(!byop_client_allows_markup(
        Some(&client),
        Some("payer"),
        101
    ));
    assert!(!byop_client_allows_markup(
        Some(&client),
        Some("owner"),
        100
    ));
    let markup = resolve_dev_markup(
        Some("client-key"),
        Some(&client),
        d("0.03"),
        Some("payer"),
        100,
    )
    .unwrap();
    assert_eq!(markup.dev_user_id, "owner");
    assert_eq!(compute_billed_price(d("0.03"), Some(&markup)), d("0.0375"));
    assert!(resolve_dev_markup(Some(""), Some(&client), d("0.03"), Some("payer"), 100,).is_none());
    assert!(
        resolve_dev_markup(Some("client-key"), Some(&client), d("0.03"), Some(""), 100,).is_none()
    );

    let reward = CommunityModelRewardInput {
        user_id: "owner".to_owned(),
        reward_rate: d("0.1"),
        base_price: Some(d("10")),
    };
    let resolved = resolve_community_model_reward(Some(&reward), d("8"), Some("payer"))
        .expect("public reward");
    assert_eq!(resolved.credit, d("0.8"));
    assert!(resolve_community_model_reward(Some(&reward), d("8"), Some("")).is_none());
}
