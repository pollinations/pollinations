-- x402 prepaid keys used to share one holding account, so one buyer's
-- overrun could spend another buyer's credit. Each key moves to its own
-- account without a login, carrying the key's remaining budget as paid
-- credit; the holding account gives up the same amount.
INSERT INTO user (id, name, email, created_at, updated_at, pack_balance, quest_pollen_restricted)
SELECT 'x402_' || id, 'x402 prepaid key', 'x402_' || id || '@x402.invalid',
    created_at, unixepoch(), COALESCE(pollen_balance, 0), 1
FROM apikey WHERE json_extract(metadata, '$.createdVia') = 'x402';
--> statement-breakpoint
UPDATE user SET pack_balance = ROUND(COALESCE(pack_balance, 0) - (
    SELECT COALESCE(SUM(pollen_balance), 0) FROM apikey
    WHERE apikey.user_id = user.id
        AND json_extract(apikey.metadata, '$.createdVia') = 'x402'
), 8)
WHERE id IN (
    SELECT user_id FROM apikey
    WHERE json_extract(metadata, '$.createdVia') = 'x402'
);
--> statement-breakpoint
UPDATE x402_key_purchase SET user_id = 'x402_' || key_id;
--> statement-breakpoint
UPDATE apikey SET user_id = 'x402_' || id, pollen_balance = NULL
WHERE json_extract(metadata, '$.createdVia') = 'x402';
