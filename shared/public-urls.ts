// Public OAuth app identifier registered only for https://pollinations.dev/play.
export const STAGING_PLAY_CLIENT_ID = "pk_vGY90KLHGjXsVq7z";
export const STAGING_WORKERS = {
    enter: "https://enter.pollinations.dev",
    gen: "https://gen.pollinations.dev",
    media: "https://media.pollinations.dev",
} as const;

export function isIsolatedStaging(env: {
    ENVIRONMENT?: string;
    BETTER_AUTH_URL?: string;
}) {
    return (
        env.ENVIRONMENT === "staging" &&
        !!env.BETTER_AUTH_URL &&
        new URL(env.BETTER_AUTH_URL).origin === STAGING_WORKERS.enter
    );
}

export const PUBLIC_URL_PROFILES = {
    pollinations: {
        root: "https://pollinations.ai",
        wildcard: "https://*.pollinations.ai",
        enter: {
            production: "https://enter.pollinations.ai",
            dev: "https://dev.enter.pollinations.ai",
        },
        gen: {
            production: "https://gen.pollinations.ai",
            dev: "https://dev.gen.pollinations.ai",
        },
    },
} as const;

export type PublicUrlProfile = keyof typeof PUBLIC_URL_PROFILES;

// Absolute URLs baked into Stripe checkout, OAuth redirects and email links.
export const ACTIVE_PUBLIC_URL_PROFILE =
    "pollinations" satisfies PublicUrlProfile;
export const PUBLIC_URLS = PUBLIC_URL_PROFILES[ACTIVE_PUBLIC_URL_PROFILE];

export const AUTH_TRUSTED_ORIGINS = Object.values(PUBLIC_URL_PROFILES).flatMap(
    ({ root, wildcard }) => [root, wildcard],
);
