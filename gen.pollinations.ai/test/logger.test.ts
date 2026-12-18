import { AsyncLocalStorage } from "node:async_hooks";
import {
    type Config,
    configure,
    getConfig,
    type LogRecord,
} from "@logtape/logtape";
import { ensureConfigured } from "@shared/logger.ts";
import type { LoggerVariables } from "@shared/middleware/logger.ts";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { logger as enterLogger } from "../../enter.pollinations.ai/src/middleware/logger.ts";
import { logger as genLogger } from "../src/middleware/logger.ts";

let originalConfig: Config<string, string> | null;
let records: LogRecord[];

beforeAll(async () => {
    await ensureConfigured({ level: "debug" });
    originalConfig = getConfig();
});

beforeEach(async () => {
    records = [];
    await configure({
        sinks: { capture: (record) => records.push(record) },
        loggers: [
            { category: [], sinks: ["capture"], lowestLevel: "debug" },
            { category: ["logtape", "meta"], lowestLevel: "warning" },
        ],
        contextLocalStorage: new AsyncLocalStorage(),
        reset: true,
    });
});

afterAll(async () => {
    if (originalConfig) await configure({ ...originalConfig, reset: true });
});

it("uses the same middleware in both services", () => {
    expect(genLogger).toBe(enterLogger);
});

describe.each([
    ["Gen", genLogger],
    ["Enter", enterLogger],
] as const)("%s request logger", (_name, logger) => {
    it.each(["local", "test", "staging", "production"])(
        "logs the route template without request URLs or headers in %s",
        async (environment) => {
            const app = new Hono<{
                Variables: LoggerVariables & { requestId: string };
            }>();
            app.use(async (c, next) => {
                c.set("requestId", "test-request");
                await next();
            });
            app.use(logger);
            app.get("/log/:prompt", (c) => {
                expect(c.var.requestStartedAt).toBeGreaterThan(0);
                c.var.log.info("handler");
                return c.text("ok", 201);
            });
            const response = await app.request(
                "https://gen.pollinations.ai/log/private-prompt?key=private-key&text=private-text",
                {
                    headers: {
                        // Client-sent forwarding headers must be ignored (#17462).
                        "x-forwarded-host": "internal.example",
                        "x-original-client-ip": "192.0.2.1",
                        "cf-connecting-ip": "192.0.2.2",
                        "user-agent": "private-agent",
                    },
                },
                { ENVIRONMENT: environment },
            );
            expect(response.status).toBe(201);
            expect(await response.text()).toBe("ok");
            const requestLogs = records.filter(
                (record) => record.category.join(":") === "hono",
            );
            const verbose = environment === "local" || environment === "test";
            expect(requestLogs.map((record) => record.rawMessage)).toEqual(
                verbose
                    ? [
                          "{method} {routePath}",
                          "handler",
                          "RESPONSE {status} {duration}ms",
                      ]
                    : ["handler"],
            );
            for (const record of requestLogs) {
                expect(record.properties).toMatchObject({
                    requestId: "test-request",
                    method: "GET",
                    routePath: "/log/:prompt",
                });
                expect(JSON.stringify(record)).not.toMatch(
                    /private-|internal\.example|192\.0\.2\.|gen\.pollinations\.ai/,
                );
            }
            if (verbose) {
                expect(requestLogs[2].properties).toMatchObject({
                    status: 201,
                    duration: expect.any(Number),
                });
            }
        },
    );
});
