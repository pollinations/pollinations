ALTER TABLE stripe_checkout_credits ADD COLUMN refund_id TEXT;
ALTER TABLE stripe_checkout_credits ADD COLUMN refund_alerted_at INTEGER;
CREATE UNIQUE INDEX idx_checkout_refund ON stripe_checkout_credits(refund_id)
    WHERE refund_id IS NOT NULL;

-- A historical clear may have been a manual approval. Only restore holds
-- that we know were lifted by a purchase.
ALTER TABLE user ADD COLUMN quest_hold_lifted_by_purchase INTEGER NOT NULL DEFAULT 0;

-- Refunds created before automatic reversal went live were handled manually.
CREATE TABLE stripe_refund_cutoff AS SELECT unixepoch() AS starts_at;
