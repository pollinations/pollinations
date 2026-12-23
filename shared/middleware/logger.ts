import {
    getLogger,
    type Logger,
    type LogLevel,
    withContext,
} from "@logtape/logtape";
import { createMiddleware } from "hono/factory";
import { routePath } from "hono/route";
import { ensureConfigured, type LogFormat } from "../logger.ts";

export type LoggerVariables = {
    log: Logger;
    requestStartedAt: number;
};

type Env = {
    Bindings: {
        LOG_LEVEL?: LogLevel;
        LOG_FORMAT?: LogFormat;
        ENVIRONMENT?: string;
    };
    Variables: LoggerVariables & { requestId?: string };
};

export const logger = createMiddleware<Env>(async (c, next) => {
    await ensureConfigured({
        level: c.env.LOG_LEVEL || "debug",
        format: c.env.LOG_FORMAT || "text",
    });
    const log = getLogger(["hono"]);
    c.set("log", log);

    const startTime = Date.now();
    c.set("requestStartedAt", startTime);
    const shouldEmitRequestLogs =
        c.env.ENVIRONMENT === "local" || c.env.ENVIRONMENT === "test";

    // Paths can contain prompts. Use the registered handler's pattern even
    // before next(), when the current route is still the logger middleware.
    const route = routePath(c, -1);

    await withContext(
        {
            requestId: c.var.requestId,
            method: c.req.method,
            routePath: route,
        },
        async () => {
            if (shouldEmitRequestLogs) {
                log.info("{method} {routePath}", {
                    method: c.req.method,
                    routePath: route,
                });
            }

            await next();

            const duration = Date.now() - startTime;
            if (shouldEmitRequestLogs) {
                log.info("RESPONSE {status} {duration}ms", {
                    status: c.res.status,
                    duration,
                });
            }
        },
    );
});
