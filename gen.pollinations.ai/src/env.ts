import type { ErrorVariables } from "@shared/error.ts";
import type { RequestIdVariables } from "hono/request-id";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import type { GenerationCacheVariables } from "@/middleware/generation-cache.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { SafetyVariables } from "@/middleware/safety.ts";
import type { ModelVariables } from "./middleware/model.ts";
import type { TrackVariables } from "./middleware/track.ts";
import type { TextVariables } from "./text/types.ts";

export type Env = {
    Bindings: CloudflareBindings & {
        LOCAL_TEXT_BURST_LIMITS?: string;
        LOCAL_TEXT_CONCURRENCY_QUEST?: string;
        LOCAL_TEXT_CONCURRENCY_TOTAL?: string;
        LOCAL_QUEST_DAILY_POLLEN?: string;
        LOCAL_PAID_POLLEN_HOLDS?: string;
        CODE_AGENTS?: DispatchNamespace;
        SITES?: DispatchNamespace;
        SITES_HOST_SUFFIX?: string;
        SANDBOX_DOMAIN?: string;
        DOCS_APP_KEY?: string;
    };
    Variables: RequestIdVariables &
        LoggerVariables &
        ErrorVariables &
        AuthVariables &
        BalanceVariables &
        GenerationCacheVariables &
        SafetyVariables &
        TrackVariables &
        ModelVariables &
        TextVariables;
};
