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
    websiteUrl: isolatedStaging ? "https://pollinations.dev" : PUBLIC_URLS.root,
};

export function genDocsUrl(path = ""): string {
    return `${config.genBaseUrl}/docs${path}`;
}
