import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Admission } from "../durable-objects/GenerationAuthAdmission.ts";
import type { AuthEnv } from "./auth.ts";

// Local rejection hints protect the global object from a hot credential. A
// cold isolate or eviction always consults the object before admitting a read.
const cooldowns = new Map<string, number>();

export function generationAdmission(c: Context<AuthEnv>) {
    const gate = () => c.env.GENERATION_AUTH_ADMISSION.getByName("global");
    let credential: string | undefined;
    let probe: number | null = null;

    function reject(seconds: number): never {
        c.header("Retry-After", String(seconds));
        throw new HTTPException(429, {
            message:
                "Too many generation requests. Please retry after the indicated delay.",
        });
    }

    return {
        async beforeLookup(id: string) {
            const until = cooldowns.get(id);
            if (until !== undefined) {
                const remaining = until - Date.now();
                if (remaining > 0) reject(Math.ceil(remaining / 1000));
                cooldowns.delete(id);
            }
            let result: Admission;
            try {
                const { success } =
                    await c.env.GENERATION_CREDENTIAL_RATE_LIMITER.limit({
                        key: id,
                    });
                result = success
                    ? await gate().admit(id)
                    : { allowed: false, retryAfter: 10 };
            } catch {
                c.header("Retry-After", "1");
                throw new HTTPException(503, {
                    message:
                        "Generation authentication is temporarily unavailable.",
                });
            }
            if (!result.allowed) {
                if (result.cooldownUntil !== undefined) {
                    if (cooldowns.size >= 1024) cooldowns.clear();
                    cooldowns.set(id, result.cooldownUntil);
                }
                reject(result.retryAfter);
            }
            credential = id;
            probe = result.probe;
        },
        finish() {
            if (!credential) return;
            const error = c.var.error;
            const restricted =
                error instanceof PaymentRequiredError &&
                error.errorCode === "QUEST_POLLEN_RESTRICTED";
            // A malformed request or transient error cannot reopen a key. A lost
            // probe is retried when its lease expires.
            const recovered =
                probe !== null && !error && c.res.ok && c.var.auth.user;
            if (restricted || recovered) {
                c.executionCtx.waitUntil(
                    gate().finish(credential, probe, restricted),
                );
            }
        },
    };
}
