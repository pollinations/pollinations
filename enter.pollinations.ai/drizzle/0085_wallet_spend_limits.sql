-- The current UTC day's actual Quest debits. Paid spending and grants do
-- not change the counter. Accounts start counting when the trial is enabled.
ALTER TABLE user ADD COLUMN quest_spend_utc_day TEXT;
ALTER TABLE user ADD COLUMN quest_spend_today REAL NOT NULL DEFAULT 0;
ALTER TABLE user ADD COLUMN allow_paid_overflow INTEGER NOT NULL DEFAULT 0
    CHECK (allow_paid_overflow IN (0, 1));
