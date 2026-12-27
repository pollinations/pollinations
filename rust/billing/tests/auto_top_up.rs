use pollinations_billing::*;
use rust_decimal::Decimal;

fn d(value: &str) -> Decimal {
    value.parse().expect("valid test decimal")
}

fn user(id: &str, pack_balance: Option<Decimal>) -> UserRecord {
    let mut user = UserRecord::new(id);
    user.pack_balance = pack_balance;
    user
}

fn attempt(
    id: &str,
    owner: &str,
    invoice_id: &str,
    amount_usd: Decimal,
    status: AutoTopUpAttemptStatus,
) -> AutoTopUpAttemptRecord {
    AutoTopUpAttemptRecord {
        id: id.to_owned(),
        user_id: owner.to_owned(),
        stripe_invoice_id: Some(invoice_id.to_owned()),
        amount_usd,
        status,
        failure_reason: None,
        created_at: 1_000,
        updated_at: 1_000,
        completed_at: None,
    }
}

#[test]
fn pending_credit_rounds_and_replay_is_inert() {
    let mut db = InMemoryBilling::new();
    let mut owner = user("owner", None);
    owner.quest_pollen_restricted = Some(true);
    owner.low_balance_notified_at = Some(123);
    db.insert_user(owner);
    db.insert_auto_top_up_attempt(attempt(
        "attempt",
        "owner",
        "invoice",
        d("20.123456789"),
        AutoTopUpAttemptStatus::Pending,
    ));

    let now_ms: UnixTimestampMs = 5_000;
    let outcome = db.credit_auto_top_up_invoice("invoice", now_ms).unwrap();
    assert_eq!(
        outcome,
        AutoTopUpCreditOutcome::Credited {
            pollen_credited: d("20.123456789")
        }
    );
    let credited_user = db.user("owner").unwrap().clone();
    assert_eq!(credited_user.pack_balance, Some(d("20.12345679")));
    assert_eq!(credited_user.last_pack_pollen, Some(d("20.123456789")));
    assert_eq!(credited_user.quest_pollen_restricted, Some(false));
    assert_eq!(credited_user.low_balance_notified_at, None);

    let paid = db
        .auto_top_up_attempt_by_invoice("invoice")
        .unwrap()
        .clone();
    assert_eq!(paid.status, AutoTopUpAttemptStatus::Paid);
    assert_eq!(paid.completed_at, Some(now_ms));
    assert_eq!(paid.updated_at, now_ms);

    let replay = db.credit_auto_top_up_invoice("invoice", 9_000).unwrap();
    assert_eq!(replay, AutoTopUpCreditOutcome::AlreadyCredited);
    assert_eq!(db.user("owner").unwrap(), &credited_user);
    assert_eq!(db.auto_top_up_attempt_by_invoice("invoice").unwrap(), &paid);
}

#[test]
fn failed_credit_is_allowed_and_clears_failure() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(d("1.005"))));
    let mut failed = attempt(
        "failed-attempt",
        "owner",
        "failed-invoice",
        d("5"),
        AutoTopUpAttemptStatus::Failed,
    );
    failed.failure_reason = Some("declined".to_owned());
    db.insert_auto_top_up_attempt(failed);

    let outcome = db
        .credit_auto_top_up_invoice("failed-invoice", 6_000)
        .unwrap();
    assert_eq!(
        outcome,
        AutoTopUpCreditOutcome::Credited {
            pollen_credited: d("5")
        }
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("6.005")));
    let paid = db.auto_top_up_attempt("failed-attempt").unwrap();
    assert_eq!(paid.status, AutoTopUpAttemptStatus::Paid);
    assert_eq!(paid.failure_reason, None);
    assert_eq!(paid.completed_at, Some(6_000));
}

#[test]
fn invalid_states_and_unknown_invoice_do_not_mutate() {
    let mut db = InMemoryBilling::new();
    let owner = user("owner", Some(d("1")));
    db.insert_user(owner.clone());
    db.insert_auto_top_up_attempt(attempt(
        "claimed",
        "owner",
        "claimed-invoice",
        d("5"),
        AutoTopUpAttemptStatus::Claimed,
    ));
    let mut paid = attempt(
        "paid",
        "owner",
        "paid-invoice",
        d("5"),
        AutoTopUpAttemptStatus::Paid,
    );
    paid.completed_at = Some(1_000);
    db.insert_auto_top_up_attempt(paid);
    db.insert_auto_top_up_attempt(attempt(
        "zero",
        "owner",
        "zero-invoice",
        Decimal::ZERO,
        AutoTopUpAttemptStatus::Pending,
    ));

    assert_eq!(
        db.credit_auto_top_up_invoice("claimed-invoice", 7_000)
            .unwrap(),
        AutoTopUpCreditOutcome::NotCreditable
    );
    assert_eq!(
        db.credit_auto_top_up_invoice("zero-invoice", 7_000)
            .unwrap(),
        AutoTopUpCreditOutcome::NotCreditable
    );
    assert_eq!(
        db.credit_auto_top_up_invoice("paid-invoice", 7_000)
            .unwrap(),
        AutoTopUpCreditOutcome::AlreadyCredited
    );
    assert_eq!(
        db.credit_auto_top_up_invoice("missing", 7_000).unwrap(),
        AutoTopUpCreditOutcome::UnknownAttempt
    );
    assert_eq!(db.user("owner").unwrap(), &owner);
    assert_eq!(
        db.auto_top_up_attempt("claimed").unwrap().status,
        AutoTopUpAttemptStatus::Claimed
    );
    assert_eq!(
        db.auto_top_up_attempt("paid").unwrap().completed_at,
        Some(1_000)
    );
}

#[test]
fn credit_uses_stored_owner_and_amount() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(d("1"))));
    db.insert_user(user("other", Some(d("10"))));
    db.insert_auto_top_up_attempt(attempt(
        "owner-attempt",
        "owner",
        "owner-invoice",
        d("7"),
        AutoTopUpAttemptStatus::Pending,
    ));

    let outcome = db
        .credit_auto_top_up_invoice("owner-invoice", 8_000)
        .unwrap();
    assert_eq!(
        outcome,
        AutoTopUpCreditOutcome::Credited {
            pollen_credited: d("7")
        }
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("8")));
    assert_eq!(db.user("other").unwrap().pack_balance, Some(d("10")));
    assert_eq!(
        db.auto_top_up_attempt("owner-attempt").unwrap().user_id,
        "owner"
    );
}

#[test]
fn attempt_schema_contains_reference_unique_invoice_index() {
    let schema = pollinations_billing::schema::BILLING_SCHEMA_SQL;
    assert!(schema.contains("CREATE TABLE IF NOT EXISTS `stripe_auto_top_up_attempt`"));
    assert!(schema
        .contains("CREATE UNIQUE INDEX IF NOT EXISTS `stripe_auto_top_up_attempt_invoice_unique`"));
    assert!(schema.contains("`low_balance_notified_at` integer"));
}
