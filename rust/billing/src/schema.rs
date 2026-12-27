//! Reference DDL for the billing subset of Enter's D1 schema.
//!
//! This is data for a future adapter, not a migration entry point. The crate
//! never executes it. The SQL types mirror the existing Drizzle tables; Rust
//! adapters must convert through decimal strings/integers, never through f64.

pub const BILLING_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS `user` (
    `id` text PRIMARY KEY NOT NULL,
    `tier_balance` real,
    `pack_balance` real,
    `quest_pollen_restricted` integer
        CHECK (`quest_pollen_restricted` IN (0, 1)),
    `last_pack_pollen` real,
    `low_balance_notified_at` integer,
    `github_id` integer
);

CREATE UNIQUE INDEX IF NOT EXISTS `user_github_id_unique`
    ON `user` (`github_id`);

CREATE TABLE IF NOT EXISTS `apikey` (
    `id` text PRIMARY KEY NOT NULL,
    `user_id` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
    `pollen_balance` real,
    `quest_pollen_only` integer DEFAULT 0 NOT NULL
);

CREATE INDEX IF NOT EXISTS `idx_apikey_user_id` ON `apikey` (`user_id`);

CREATE TABLE IF NOT EXISTS `wallet_hold` (
    `id` text PRIMARY KEY NOT NULL,
    `user_id` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
    `bucket` text NOT NULL CHECK (`bucket` IN ('tier', 'pack')),
    `amount` real NOT NULL CHECK (`amount` > 0),
    `created_at` integer NOT NULL DEFAULT (unixepoch()),
    `api_key_id` text,
    `key_amount` real NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS `wallet_hold_user_created`
    ON `wallet_hold` (`user_id`, `created_at`);
CREATE INDEX IF NOT EXISTS `wallet_hold_api_key_created`
    ON `wallet_hold` (`api_key_id`, `created_at`)
    WHERE `api_key_id` IS NOT NULL;

CREATE TABLE IF NOT EXISTS `rewards` (
    `id` text PRIMARY KEY NOT NULL,
    `idempotency_key` text NOT NULL UNIQUE,
    `user_id` text REFERENCES `user`(`id`) ON DELETE SET NULL,
    `quest_id` text,
    `title` text NOT NULL,
    `url` text,
    `pollen_amount` real NOT NULL,
    `balance_bucket` text NOT NULL CHECK (`balance_bucket` IN ('tier', 'pack')),
    `earned_at` integer NOT NULL,
    `claimed_at` integer
);

CREATE INDEX IF NOT EXISTS `idx_rewards_user_id` ON `rewards` (`user_id`);
CREATE INDEX IF NOT EXISTS `idx_rewards_quest_user`
    ON `rewards` (`quest_id`, `user_id`);
CREATE INDEX IF NOT EXISTS `idx_rewards_claimed_at`
    ON `rewards` (`claimed_at`, `id`);

CREATE TABLE IF NOT EXISTS `quest_backup_spend` (
    `day` text PRIMARY KEY NOT NULL,
    `amount` real NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS `stripe_checkout_credits` (
    `session_id` text PRIMARY KEY NOT NULL,
    `event_id` text NOT NULL,
    `event_type` text NOT NULL,
    `user_id` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
    `pollen_credited` real NOT NULL,
    `created_at` integer NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS `idx_stripe_checkout_credits_user_id`
    ON `stripe_checkout_credits` (`user_id`);

-- Auto-top-up attempt timestamps are Unix milliseconds.
CREATE TABLE IF NOT EXISTS `stripe_auto_top_up_attempt` (
    `id` text PRIMARY KEY NOT NULL,
    `user_id` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
    `stripe_invoice_id` text,
    `amount_usd` integer NOT NULL,
    `status` text NOT NULL
        CHECK (`status` IN ('claimed', 'pending', 'paid', 'failed')),
    `failure_reason` text,
    `created_at` integer NOT NULL,
    `updated_at` integer NOT NULL,
    `completed_at` integer
);

CREATE UNIQUE INDEX IF NOT EXISTS `stripe_auto_top_up_attempt_invoice_unique`
    ON `stripe_auto_top_up_attempt` (`stripe_invoice_id`)
    WHERE `stripe_invoice_id` IS NOT NULL;
"#;
