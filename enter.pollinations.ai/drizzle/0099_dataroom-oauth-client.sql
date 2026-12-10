-- Sign-in for the investor data room (docs.pollinations.ai) and seed deck
-- (pitch.pollinations.ai), Pages projects myceli-ai-docs and myceli-ai-pitch.
-- Same admin-only rule as KPI and Economics. The preview callbacks are the
-- fixed `preview` branch alias of each Pages project.
INSERT INTO `oauth_client` (
    `id`, `client_id`, `disabled`, `skip_consent`, `scopes`, `created_at`,
    `updated_at`, `name`, `redirect_uris`, `token_endpoint_auth_method`,
    `grant_types`, `response_types`, `public`, `type`, `require_pkce`
) VALUES (
    'internal-dataroom', 'pk_1cB3vDyI6HNrunSV', false, true,
    '["openid","profile","email"]', unixepoch(), unixepoch(),
    'Pollinations Data Room',
    '["https://docs.pollinations.ai/auth/callback","https://pitch.pollinations.ai/auth/callback","https://preview.myceli-ai-docs.pages.dev/auth/callback","https://preview.myceli-ai-pitch.pages.dev/auth/callback"]',
    'none', '["authorization_code"]', '["code"]', true,
    'user-agent-based', true
);
