// Only the team gate uses the custom domain. The test services stay isolated.
export const STAGING_GATE = {
    origin: "https://pollinations.dev",
    clientId: "pk_internal_staging",
} as const;

// Never trust a workers.dev wildcard for auth.
export const STAGING_WORKERS = {
    enter: "https://enter.myceli-staging.workers.dev",
    gen: "https://gen.myceli-staging.workers.dev",
} as const;

export const PUBLIC_URL_PROFILES = {
    pollinations: {
        root: "https://pollinations.ai",
        wildcard: "https://*.pollinations.ai",
        enter: {
            production: "https://enter.pollinations.ai",
            staging: "https://staging.enter.pollinations.ai",
            dev: "https://dev.enter.pollinations.ai",
        },
        gen: {
            production: "https://gen.pollinations.ai",
            staging: "https://staging.gen.pollinations.ai",
            dev: "https://dev.gen.pollinations.ai",
        },
    },
    myceli: {
        root: "https://myceli.ai",
        wildcard: "https://*.myceli.ai",
        enter: {
            production: "https://enter.myceli.ai",
            staging: "https://staging.enter.myceli.ai",
            dev: "https://dev.enter.myceli.ai",
        },
        gen: {
            production: "https://gen.myceli.ai",
            staging: "https://staging.gen.myceli.ai",
            dev: "https://dev.gen.myceli.ai",
        },
    },
} as const;

export type PublicUrlProfile = keyof typeof PUBLIC_URL_PROFILES;

// Under the proxy plan, the public surface is always *.pollinations.ai.
// Myceli is the upstream — never reached directly by end users — so absolute
// URLs baked into Stripe checkout, OAuth redirects, and email links must use
// the Pollinations profile.
export const ACTIVE_PUBLIC_URL_PROFILE =
    "pollinations" satisfies PublicUrlProfile;
export const PUBLIC_URLS = PUBLIC_URL_PROFILES[ACTIVE_PUBLIC_URL_PROFILE];

export const AUTH_TRUSTED_ORIGINS = Object.values(PUBLIC_URL_PROFILES).flatMap(
    ({ root, wildcard }) => [root, wildcard],
);
