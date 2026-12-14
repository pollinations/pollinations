import { jwtVerify, SignJWT } from "jose";
import { STAGING_WORKERS } from "../public-urls.ts";

// A short-lived bearer credential the Enter dashboard mints from its session
// cookie, so the dashboard calls the public API like any other client instead
// of keeping cookie-only copies of the same routes. It acts as the account
// owner with no key restrictions. It is not tied to the cookie session:
// signing out leaves it valid until it expires.
export const SESSION_TOKEN_PREFIX = "sess_";
export const SESSION_TOKEN_TTL_SECONDS = 900;

const SESSION_TOKEN_ISSUER = "enter.pollinations.ai";
const MAX_CLOCK_SKEW_SECONDS = 5;

export type SessionTokenEnv = {
    BETTER_AUTH_SECRET?: string;
    ENVIRONMENT?: string;
    BETTER_AUTH_URL?: string;
};

function sessionConfig(env: SessionTokenEnv) {
    if (!env.BETTER_AUTH_SECRET || !env.ENVIRONMENT?.trim())
        throw new Error("Missing session token configuration");

    // Only Worker configuration selects the audience. Local Gen runs as
    // "development", and the two staging accounts share the "staging" label.
    let scope = env.ENVIRONMENT;
    if (scope === "development") scope = "local";
    if (
        scope === "staging" &&
        env.BETTER_AUTH_URL &&
        new URL(env.BETTER_AUTH_URL).origin === STAGING_WORKERS.enter
    )
        scope = "isolated-staging";
    return {
        audience: `pollinations-api:${scope}`,
        key: new TextEncoder().encode(
            `pollinations-session-token:v1\0${env.BETTER_AUTH_SECRET}`,
        ),
    };
}

export async function signSessionToken(
    env: SessionTokenEnv,
    userId: string,
    issuedAt = Math.floor(Date.now() / 1000),
): Promise<string> {
    const { key, audience } = sessionConfig(env);
    const token = await new SignJWT({})
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer(SESSION_TOKEN_ISSUER)
        .setAudience(audience)
        .setSubject(userId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + SESSION_TOKEN_TTL_SECONDS)
        .sign(key);
    return `${SESSION_TOKEN_PREFIX}${token}`;
}

/**
 * Returns the user id a `sess_` token was minted for. Throws if it is
 * invalid. Callers check the prefix.
 */
export async function verifySessionToken(
    token: string,
    env: SessionTokenEnv,
): Promise<string> {
    const { key, audience } = sessionConfig(env);
    const { payload } = await jwtVerify(
        token.slice(SESSION_TOKEN_PREFIX.length),
        key,
        {
            algorithms: ["HS256"],
            issuer: SESSION_TOKEN_ISSUER,
            audience,
            clockTolerance: MAX_CLOCK_SKEW_SECONDS,
            typ: "JWT",
            requiredClaims: ["exp", "sub"],
        },
    );
    if (typeof payload.sub !== "string" || !payload.sub) {
        throw new Error("Invalid session token subject");
    }
    return payload.sub;
}
