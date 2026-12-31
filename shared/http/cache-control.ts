// Generated request IDs represent logical results: an older cached version
// remains acceptable even if regeneration after expiry produces different bytes.
// Random unlisted upload IDs are never reused. Both use long-lived caching.
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
// An owner can delete their upload. The URL stops working at once because
// Cloudflare does not cache Worker responses; this caps how long a browser
// copy outlives the delete; private keeps shared proxies from holding one.
export const DELETABLE_CACHE_CONTROL = "private, max-age=86400";
