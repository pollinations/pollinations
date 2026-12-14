import { PUBLIC_URLS, STAGING_WORKERS } from "@shared/public-urls.ts";

function stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, "");
}

const configuredApiBaseUrl = import.meta.env.VITE_API_BASE_URL
    ? stripTrailingSlash(import.meta.env.VITE_API_BASE_URL)
    : undefined;

const developmentBaseUrl = window.location.origin;
const isolatedStaging = developmentBaseUrl === STAGING_WORKERS.enter;

const environmentConfig = {
    development: {
        baseUrl: developmentBaseUrl,
        apiBaseUrl: configuredApiBaseUrl ?? "/api",
        genBaseUrl:
            import.meta.env.VITE_GEN_BASE_URL ?? "http://localhost:8788",
        authPath: "/api/auth",
    },
    staging: {
        baseUrl: isolatedStaging
            ? STAGING_WORKERS.enter
            : PUBLIC_URLS.enter.staging,
        apiBaseUrl: configuredApiBaseUrl ?? "/api",
        genBaseUrl: isolatedStaging
            ? STAGING_WORKERS.gen
            : PUBLIC_URLS.gen.staging,
        authPath: "/api/auth",
    },
    production: {
        baseUrl: PUBLIC_URLS.enter.production,
        apiBaseUrl: configuredApiBaseUrl ?? "/api",
        genBaseUrl: PUBLIC_URLS.gen.production,
        authPath: "/api/auth",
    },
} as const;

export const config = {
    ...environmentConfig[
        import.meta.env.MODE as keyof typeof environmentConfig
    ],
    isolatedStaging,
};

export function genDocsUrl(path = ""): string {
    return `${config.genBaseUrl}/docs${path}`;
}

// Never fall back to a saved production key when pasting a staging example.
export function cliCommand(command: string) {
    if (!isolatedStaging) return command;
    return `POLLINATIONS_API_KEY="\${STAGING_API_KEY:?Set STAGING_API_KEY}" POLLINATIONS_BASE_URL=${STAGING_WORKERS.gen} POLLINATIONS_ENTER_URL=${STAGING_WORKERS.enter} POLLINATIONS_MEDIA_URL=${STAGING_WORKERS.media} ${command}`;
}
