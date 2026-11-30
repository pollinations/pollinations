-- Purchase history is independent of spendable balance and the legacy tier.
ALTER TABLE user ADD COLUMN has_purchased_pack INTEGER NOT NULL DEFAULT 0
    CHECK (has_purchased_pack IN (0, 1));
--> statement-breakpoint
UPDATE user SET has_purchased_pack = 1
WHERE id IN (
    SELECT user_id FROM stripe_checkout_credits WHERE pollen_credited > 0
    UNION ALL
    SELECT user_id FROM stripe_auto_top_up_attempt WHERE status = 'paid' AND amount_usd > 0
    UNION ALL
    SELECT user_id FROM polar_checkout_credits WHERE pollen_credited > 0
    UNION ALL
    SELECT user_id FROM x402_key_purchase WHERE credited_at IS NOT NULL
);
