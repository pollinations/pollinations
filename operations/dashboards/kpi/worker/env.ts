import type {
    DurableObjectNamespace,
    KVNamespace,
} from "@cloudflare/workers-types";
import type { KpiTinybirdQueue } from "./index.ts";

export type Env = {
    Bindings: {
        ASSETS: { fetch: typeof fetch };
        KPI_TINYBIRD_QUEUE: DurableObjectNamespace<KpiTinybirdQueue>;
        KPI_FINISHED_WEEKS?: KVNamespace;
        TINYBIRD_INGEST_URL: string;
        TINYBIRD_READ_TOKEN: string;
        POLLINATIONS_AUTH_BASE_URL?: string;
        POLLINATIONS_OAUTH_CLIENT_ID: string;
        POLLINATIONS_AUTH_SESSION_SECRET: string;
    };
};
