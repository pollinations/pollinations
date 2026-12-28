-- A hold also sets aside part of a finite API-key budget. Keeping that share
-- on the hold, instead of subtracting it from apikey.pollen_balance, means a
-- request that dies before settling frees the key's budget when its hold stops
-- counting, as it already frees the wallet. Settlement debits the key in the
-- same batch that charges the wallet and deletes the hold.
-- Additive: a Worker that predates these columns still inserts holds.
ALTER TABLE wallet_hold ADD COLUMN api_key_id TEXT;
ALTER TABLE wallet_hold ADD COLUMN key_amount REAL NOT NULL DEFAULT 0;
CREATE INDEX wallet_hold_api_key_created ON wallet_hold(api_key_id, created_at)
    WHERE api_key_id IS NOT NULL;
