import type { ErrorVariables } from "@shared/error.ts";
import type { MediaLibraryPage } from "@shared/media-library.ts";
import type { RequestIdVariables } from "hono/request-id";
import type { LoggerVariables } from "./middleware/logger.ts";

export type Env = {
    Bindings: CloudflareBindings & {
        MEDIA_LIBRARY: {
            listLibrary(
                userId: string,
                appId: string | null,
                options: {
                    limit: number;
                    cursor?: string;
                    q?: string;
                    source?: "uploaded" | "generated";
                },
            ): Promise<MediaLibraryPage | 429>;
            deleteUpload(
                userId: string,
                id: string,
                storedAt: string,
            ): Promise<
                | { deleted: true; id: string }
                | { error: string; status: 403 | 404 | 409 }
            >;
            extendLibrary(
                userId: string,
                appId: string | null,
                id: string,
                storedAt: string,
            ): Promise<{ expiresAt: string } | null | 429>;
            removeFromLibrary(
                userId: string,
                id: string,
            ): Promise<{ removed: true; id: string } | null | 429>;
        };
        REFUSAL_METRICS?: AnalyticsEngineDataset;
        REFUSAL_SERVICE?: string;
        AUTO_TOP_UP_PREVIOUS_TOKEN_SHA256?: string;
        AUTO_TOP_UP_PREVIOUS_TOKEN_UNTIL?: string;
        ACCOUNT_RATE_LIMITER?: RateLimit;
        ACTION_RATE_LIMITER?: RateLimit;
        DEVICE_CODE_APP_RATE_LIMITER?: RateLimit;
        PUBLIC_ROUTE_RATE_LIMITER?: RateLimit;
        PUBLIC_ROUTE_IP_RATE_LIMITER?: RateLimit;
        SESSION_COOKIE_RATE_LIMITER?: RateLimit;
        DEVICE_POLL_RATE_LIMITER?: RateLimit;
        DEVICE_POLL_IP_RATE_LIMITER?: RateLimit;
        WEFT_SELLER_API_KEY?: string;
        WEFT_FACILITATOR_URL?: string;
        WEFT_PAY_TO?: string;
        WEFT_NETWORK?: string;
        X402_HOLDING_USER_ID?: string;
        CODE_AGENT_DEPLOY_API_TOKEN?: string;
        CODE_AGENT_DISPATCH_NAMESPACE?: string;
        SITES_DISPATCH_NAMESPACE?: string;
        SITES_HOST_SUFFIX?: string;
        SITES_UNLIMITED_USER_ID?: string;
        CODE_AGENT_CONTEXT?: {
            authorization: string;
            origin: string;
        };
    };
    Variables: RequestIdVariables & LoggerVariables & ErrorVariables;
};
