use pollinations_billing::*;
use rust_decimal::Decimal;
use std::path::PathBuf;

fn d(value: &str) -> Decimal {
    value.parse().expect("valid test decimal")
}

fn temp_db() -> PathBuf {
    std::env::temp_dir().join(format!(
        "pollinations-billing-{}.sqlite",
        uuid::Uuid::new_v4()
    ))
}

fn user(id: &str, tier: Option<Decimal>, pack: Option<Decimal>) -> UserRecord {
    let mut user = UserRecord::new(id);
    user.tier_balance = tier;
    user.pack_balance = pack;
    user
}

#[test]
fn sqlite_preserves_billing_contracts_across_reopen() {
    let path = temp_db();
    {
        let mut db = SqliteBilling::new(&path).expect("open SQLite");
        db.insert_user(user("u", Some(d("10")), Some(d("2"))))
            .expect("insert user");
        let mut key = ApiKeyRecord::new("key", "u");
        key.pollen_balance = Some(d("8"));
        db.insert_api_key(key).expect("insert key");
        let hold = WalletHoldInput {
            id: "hold".to_owned(),
            user_id: "u".to_owned(),
            bucket: BalanceBucket::Tier,
            amount: d("3"),
        };
        assert!(db.reserve_wallet_hold(&hold, 100).expect("reserve hold"));
        let reward = RecordRewardInput {
            idempotency_key: "reward-key".to_owned(),
            user_id: "u".to_owned(),
            amount: d("4"),
            bucket: BalanceBucket::Pack,
            quest_id: Some("quest".to_owned()),
            title: "Reward".to_owned(),
            url: None,
        };
        let recorded = db.record_rewards(vec![reward], 100).expect("record reward");
        assert_eq!(recorded.recorded, 1);
        db.insert_auto_top_up_attempt(AutoTopUpAttemptRecord {
            id: "attempt".to_owned(),
            user_id: "u".to_owned(),
            stripe_invoice_id: Some("invoice".to_owned()),
            amount_usd: d("20"),
            status: AutoTopUpAttemptStatus::Pending,
            failure_reason: None,
            created_at: 100,
            updated_at: 100,
            completed_at: None,
        })
        .expect("insert attempt");
        db.credit_stripe_checkout_session(
            &VerifiedCheckoutSession {
                session_id: "session".to_owned(),
                event_id: "event".to_owned(),
                event_type: CHECKOUT_SESSION_COMPLETED_EVENT.to_owned(),
                user_id: "u".to_owned(),
                pollen_credited: d("5"),
                paid: true,
            },
            123,
        )
        .expect("credit checkout");
    }

    {
        let mut db = SqliteBilling::open(&path).expect("reopen SQLite");
        assert_eq!(db.get_user_balance("u").unwrap().tier_balance, d("10"));
        assert_eq!(db.get_user_balance("u").unwrap().pack_balance, d("7"));
        assert!(db.hold("hold").is_some());
        assert_eq!(db.rewards().count(), 1);
        assert_eq!(
            db.auto_top_up_attempt_by_invoice("invoice").unwrap().status,
            AutoTopUpAttemptStatus::Pending
        );
        assert_eq!(
            db.checkout_credit("session").unwrap().pollen_credited,
            d("5")
        );
        assert!(db.api_key("key").is_some());
    }
    let _ = std::fs::remove_file(path);
}

#[test]
fn sqlite_transaction_rollback_is_durable() {
    let path = temp_db();
    {
        let mut db = SqliteBilling::new(&path).expect("open SQLite");
        db.insert_user(user("u", Some(d("10")), Some(Decimal::ZERO)))
            .unwrap();
        let result: Result<()> = db.transaction(|db| {
            db.credit_user_balance("u", BalanceBucket::Tier, d("5"))?;
            Err(BillingError::Persistence("rollback".to_owned()))
        });
        assert!(result.is_err());
        assert_eq!(db.user("u").unwrap().tier_balance, Some(d("10")));
    }
    {
        let mut db = SqliteBilling::open(&path).expect("reopen SQLite");
        assert_eq!(db.get_user_balance("u").unwrap().tier_balance, d("10"));
    }
    let _ = std::fs::remove_file(path);
}

#[test]
fn sqlite_refresh_cannot_discard_open_transaction_state() {
    let mut db = SqliteBilling::in_memory().expect("open in-memory SQLite");
    db.insert_user(user("u", Some(d("10")), Some(Decimal::ZERO)))
        .unwrap();
    let result: Result<()> = db.transaction(|db| {
        db.credit_user_balance("u", BalanceBucket::Tier, d("5"))?;
        assert!(db.refresh().is_err());
        Ok(())
    });
    assert!(result.is_ok());
    assert_eq!(db.user("u").unwrap().tier_balance, Some(d("15")));
}
