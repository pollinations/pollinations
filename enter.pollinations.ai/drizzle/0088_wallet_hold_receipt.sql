-- A transient settlement result, removed with its hold after the request.
ALTER TABLE wallet_hold ADD COLUMN settlement_receipt TEXT;
