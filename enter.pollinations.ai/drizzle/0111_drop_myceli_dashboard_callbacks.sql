-- The dashboards no longer serve *.myceli.ai; keep only their pollinations.ai
-- callbacks. Each update matches the exact value 0063 registered.
UPDATE oauth_client
SET redirect_uris = '["https://observability.pollinations.ai/auth/callback"]'
WHERE id = 'internal-observability'
  AND redirect_uris = '["https://observability.pollinations.ai/auth/callback","https://observability.myceli.ai/auth/callback"]';

UPDATE oauth_client
SET redirect_uris = '["https://kpi.pollinations.ai/auth/callback"]'
WHERE id = 'internal-kpi'
  AND redirect_uris = '["https://kpi.pollinations.ai/auth/callback","https://kpi.myceli.ai/auth/callback"]';

UPDATE oauth_client
SET redirect_uris = '["https://economics.pollinations.ai/auth/callback"]'
WHERE id = 'internal-economics'
  AND redirect_uris = '["https://economics.pollinations.ai/auth/callback","https://economics.myceli.ai/auth/callback"]';
