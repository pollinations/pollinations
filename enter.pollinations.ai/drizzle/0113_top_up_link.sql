-- "Top me up" link: another person pays, and this account gets the credit.
-- NULL means the link is off; a new code makes the old link stop working.
ALTER TABLE user ADD COLUMN top_up_code TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX user_top_up_code_unique ON user (top_up_code);
--> statement-breakpoint
-- Who paid, when it wasn't the account in user_id. No foreign key: clearing it
-- with a deleted payer would turn the row into the receiver's own purchase.
ALTER TABLE stripe_checkout_credits ADD COLUMN payer_user_id TEXT;
