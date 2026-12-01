import type { ErrorVariables } from "@shared/error.ts";
import type { RequestIdVariables } from "hono/request-id";
import type { KeyCreationGate } from "./durable-objects/key-creation-gate.ts";
import type { LoggerVariables } from "./middleware/logger.ts";

export type Env = {
    Bindings: CloudflareBindings & {
        ACTION_RATE_LIMITER?: RateLimit;
        DEVICE_POLL_RATE_LIMITER?: RateLimit;
        DEVICE_POLL_IP_RATE_LIMITER?: RateLimit;
        KEY_CREATION_RATE_LIMITER?: RateLimit;
        KEY_CREATION_GATE?: DurableObjectNamespace<KeyCreationGate>;
        WEFT_SELLER_API_KEY?: string;
        WEFT_FACILITATOR_URL?: string;
        WEFT_PAY_TO?: string;
        WEFT_NETWORK?: string;
        X402_HOLDING_USER_ID?: string;
        CODE_AGENT_DEPLOY_API_TOKEN?: string;
        CODE_AGENT_DISPATCH_NAMESPACE?: string;
        SITES_DISPATCH_NAMESPACE?: string;
        SITES_HOST_SUFFIX?: string;
        CODE_AGENT_CONTEXT?: {
            authorization: string;
            origin: string;
        };
    };
    Variables: RequestIdVariables & LoggerVariables & ErrorVariables;
};
