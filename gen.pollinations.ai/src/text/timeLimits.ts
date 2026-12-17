// Deadline for direct provider text legs. Portkey legs get theirs from the
// gateway (x-portkey-request-timeout) and community legs from
// communityEndpointFetch, but the direct chat and Responses transports ride
// plain fetch: without a signal, a silent provider hangs the request until
// the platform proxy cut (~300 s), the throw-then-fallback design in
// src/fallback.ts never fires, and the caller's wallet hold stays locked.
// 290 s matches the Portkey convention (PORTKEY_REQUEST_TIMEOUT_MS in
// generateTextPortkey.ts), just before the proxy cut.
export const DIRECT_PROVIDER_TIMEOUT_MS = 290_000;
