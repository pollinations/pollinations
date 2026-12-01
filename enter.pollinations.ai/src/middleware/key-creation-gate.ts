import { extractApiKey } from "@shared/auth/api-key.ts";
import { bytesToHex, getRealClientIp } from "@shared/client-ip.ts";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../env.ts";

export const keyCreationGate = createMiddleware<Env>(async (c, next) => {
    const gate = c.env.KEY_CREATION_GATE;
    if (!gate) {
        if (
            c.env.ENVIRONMENT === "production" ||
            c.env.ENVIRONMENT === "staging"
        ) {
            throw new HTTPException(503, {
                message: "API key creation is temporarily unavailable.",
            });
        }
        return next();
    }

    const credential = extractApiKey(c.req.raw);
    const caller = credential
        ? `key:${credential}`
        : `ip:${getRealClientIp(c)}`;
    const hash = bytesToHex(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(caller)),
    );

    let allowed: boolean;
    try {
        allowed = await gate.getByName("api-key-creation").admit(hash);
    } catch (cause) {
        throw new HTTPException(503, {
            message: "API key creation is temporarily unavailable.",
            cause,
        });
    }
    if (!allowed) {
        c.header("Retry-After", "10");
        throw new HTTPException(429, {
            message:
                "Too many API key creation requests. Please try again shortly.",
        });
    }
    await next();
});
