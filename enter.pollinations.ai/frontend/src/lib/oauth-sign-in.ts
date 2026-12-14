import { STAGING_WORKERS } from "@shared/public-urls.ts";

// The team gate has already resolved its destination to an Enter path.
export function stagingSignInCallback(pathname: string) {
    return (
        STAGING_WORKERS.enter + (pathname === "/keys" ? "/keys" : "/account")
    );
}

// Resume the issuer's authorization request after Google establishes a session.
// Keep the complete signed query: the issuer validates it and the client callback.
export function oauthSignInCallback(location: string) {
    const url = new URL(location);
    url.pathname = "/api/auth/oauth2/authorize";
    url.hash = "";
    return url.toString();
}
