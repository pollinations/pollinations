-- Deleting an account cascades to device_code and checks x402_key_purchase,
-- and deleting an API key checks x402_key_purchase. Without these indexes each
-- check scanned the whole table (about 354,000 device_code rows on 4 December).
-- The expires_at index lets the cron delete expired device codes in batches.
CREATE INDEX idx_device_code_user_id ON device_code(user_id);
CREATE INDEX idx_device_code_expires_at ON device_code(expires_at);
CREATE INDEX idx_x402_key_purchase_user_id ON x402_key_purchase(user_id);
CREATE INDEX idx_x402_key_purchase_key_id ON x402_key_purchase(key_id);
