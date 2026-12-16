-- Public identity-only client for the private staging entry point.
INSERT INTO `oauth_client` (
    `id`, `client_id`, `disabled`, `skip_consent`, `scopes`, `created_at`,
    `updated_at`, `name`, `redirect_uris`, `token_endpoint_auth_method`,
    `grant_types`, `response_types`, `public`, `type`, `require_pkce`
) VALUES (
    'internal-staging', 'pk_internal_staging', false, true,
    '["openid","profile","email"]', unixepoch(), unixepoch(),
    'Pollinations Staging', '["https://pollinations.dev/auth/callback"]',
    'none', '["authorization_code"]', '["code"]', true,
    'user-agent-based', true
);
