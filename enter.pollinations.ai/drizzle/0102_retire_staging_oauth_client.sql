-- Retire only the former staging gate registered in 0100.
DELETE FROM oauth_client
WHERE id = 'internal-staging' AND client_id = 'pk_internal_staging'
  AND public = 1 AND redirect_uris = '["https://pollinations.dev/auth/callback"]';
