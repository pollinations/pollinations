use pollinations_billing::*;
use rust_decimal::Decimal;

fn d(value: &str) -> Decimal {
    value.parse().expect("valid test decimal")
}

fn user(id: &str, pack: Option<Decimal>) -> UserRecord {
    let mut user = UserRecord::new(id);
    user.pack_balance = pack;
    user
}

#[test]
fn enrollment_and_verified_invoice_credit_use_loopback_only() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(d("1"))));
    let mut stripe = LoopbackStripe::new();

    let outcome = enroll_auto_top_up(&mut db, &mut stripe, "owner", true, Some(d("20")), 1_000)
        .expect("enrollment");
    let AutoTopUpEnrollmentOutcome::Created {
        attempt_id,
        invoice_id,
    } = outcome
    else {
        panic!("expected invoice creation");
    };
    assert_eq!(stripe.invoice_count(), 1);
    let attempt = db.auto_top_up_attempt(&attempt_id).unwrap();
    assert_eq!(attempt.status, AutoTopUpAttemptStatus::Pending);
    assert_eq!(
        attempt.stripe_invoice_id.as_deref(),
        Some(invoice_id.as_str())
    );
    assert_eq!(attempt.created_at, 1_000);
    assert_eq!(attempt.updated_at, 1_000);

    assert_eq!(
        credit_verified_auto_top_up(&mut db, &mut stripe, &invoice_id, 2_000).unwrap(),
        AutoTopUpCreditOutcome::NotCreditable
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("1")));

    assert!(stripe.mark_invoice_paid(&invoice_id));
    assert_eq!(
        credit_verified_auto_top_up(&mut db, &mut stripe, &invoice_id, 2_000).unwrap(),
        AutoTopUpCreditOutcome::Credited {
            pollen_credited: d("20")
        }
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("21")));
    assert_eq!(
        db.auto_top_up_attempt(&attempt_id).unwrap().status,
        AutoTopUpAttemptStatus::Paid
    );

    assert_eq!(
        credit_verified_auto_top_up(&mut db, &mut stripe, &invoice_id, 3_000).unwrap(),
        AutoTopUpCreditOutcome::AlreadyCredited
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("21")));
}

#[test]
fn provider_failure_is_persisted_and_invalid_packs_do_not_call_stripe() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(Decimal::ZERO)));
    let mut stripe = LoopbackStripe::new();
    stripe.fail_next_invoice_creation();

    let error = enroll_auto_top_up(&mut db, &mut stripe, "owner", true, Some(d("20")), 1_000)
        .expect_err("provider failure");
    assert!(error.to_string().contains("loopback"));
    let attempt = db.auto_top_up_attempts().next().unwrap();
    assert_eq!(attempt.status, AutoTopUpAttemptStatus::Failed);
    assert!(attempt
        .failure_reason
        .as_deref()
        .unwrap()
        .contains("loopback"));
    assert_eq!(stripe.invoice_count(), 0);

    let outcome = enroll_auto_top_up(&mut db, &mut stripe, "owner", true, Some(d("2")), 2_000)
        .expect("invalid pack is a skip");
    assert_eq!(
        outcome,
        AutoTopUpEnrollmentOutcome::Skipped(AutoTopUpSkipReason::PackInvalid)
    );
    assert_eq!(db.auto_top_up_attempts().count(), 1);
    assert_eq!(stripe.invoice_count(), 0);
}

#[test]
fn verified_invoice_must_match_the_persisted_attempt() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(Decimal::ZERO)));
    db.insert_user(user("other", Some(d("10"))));
    let mut stripe = LoopbackStripe::new();
    let outcome =
        enroll_auto_top_up(&mut db, &mut stripe, "owner", true, Some(d("20")), 1_000).unwrap();
    let AutoTopUpEnrollmentOutcome::Created {
        attempt_id,
        invoice_id,
    } = outcome
    else {
        panic!("expected invoice creation");
    };
    let mut changed = db.auto_top_up_attempt(&attempt_id).unwrap().clone();
    changed.user_id = "other".to_owned();
    db.insert_auto_top_up_attempt(changed);
    assert!(stripe.mark_invoice_paid(&invoice_id));

    assert_eq!(
        credit_verified_auto_top_up(&mut db, &mut stripe, &invoice_id, 2_000).unwrap(),
        AutoTopUpCreditOutcome::NotCreditable
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(Decimal::ZERO));
    assert_eq!(db.user("other").unwrap().pack_balance, Some(d("10")));
}

#[test]
fn verified_checkout_credit_is_idempotent() {
    let mut db = InMemoryBilling::new();
    db.insert_user(user("owner", Some(d("1"))));
    let mut stripe = LoopbackStripe::new();
    let session = VerifiedCheckoutSession {
        session_id: "session".to_owned(),
        event_id: "event".to_owned(),
        event_type: CHECKOUT_SESSION_COMPLETED_EVENT.to_owned(),
        user_id: "owner".to_owned(),
        pollen_credited: d("5"),
        paid: true,
    };
    stripe.insert_checkout_session(session);

    assert_eq!(
        credit_verified_checkout_session(&mut db, &mut stripe, "session", 123).unwrap(),
        CheckoutCreditOutcome::Credited {
            pollen_credited: d("5")
        }
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("6")));
    assert_eq!(db.checkout_credit("session").unwrap().created_at, 123);
    assert_eq!(
        credit_verified_checkout_session(&mut db, &mut stripe, "session", 456).unwrap(),
        CheckoutCreditOutcome::AlreadyCredited
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("6")));

    let unpaid = VerifiedCheckoutSession {
        session_id: "unpaid".to_owned(),
        event_id: "unpaid-event".to_owned(),
        event_type: CHECKOUT_SESSION_COMPLETED_EVENT.to_owned(),
        user_id: "owner".to_owned(),
        pollen_credited: d("5"),
        paid: false,
    };
    stripe.insert_checkout_session(unpaid);
    assert_eq!(
        credit_verified_checkout_session(&mut db, &mut stripe, "unpaid", 456).unwrap(),
        CheckoutCreditOutcome::NotCreditable
    );
    assert!(db.checkout_credit("unpaid").is_none());
}
