import { DurableObject } from "cloudflare:workers";

import {
    applySandflowLimit,
    SANDFLOW_LEASE_MS,
    type SandflowAction,
    type SandflowQuota,
} from "../model3d/sandflowLimits.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Avoid waking high-RPM buckets immediately after they refill.
const CLEANUP_GRACE_MS = 5 * MINUTE_MS;
// Recover abandoned slots after the coordinator's 14-minute execution step.
const LEASE_MS = 15 * MINUTE_MS;

type RateLimitState = {
    rpm: number;
    tokens: number;
    updatedAt: number;
    // Only the shared free-model bucket retains admissions, at most 2,000.
    admissions?: number[];
    active?: { id: string; until: number }[];
};

/** One bucket per account, shared across free models or scoped to one model. */
export class CommunityModelRateLimiter extends DurableObject<CloudflareBindings> {
    private state: RateLimitState | null = null;

    constructor(ctx: DurableObjectState, env: CloudflareBindings) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.state =
                (await ctx.storage.get<RateLimitState>("state")) ?? null;
        });
    }

    async check(
        limit: number,
        dailyLimit?: number,
        concurrentLimit?: number,
    ): Promise<
        | { allowed: true; ticket?: string }
        | {
              allowed: false;
              retryAfterSeconds: number;
              daily: boolean;
              concurrent?: boolean;
          }
    > {
        const now = Date.now();
        const capacity = Math.max(1, limit);
        const previous = this.state;
        const active = concurrentLimit
            ? (previous?.active?.filter((job) => job.until > now) ?? [])
            : undefined;
        if (concurrentLimit && active && active.length >= concurrentLimit) {
            return {
                allowed: false,
                concurrent: true,
                daily: false,
                retryAfterSeconds: 3,
            };
        }
        const limitChanged = previous !== null && previous.rpm !== limit;
        const state = previous
            ? {
                  rpm: limit,
                  tokens: Math.min(
                      capacity,
                      previous.tokens +
                          ((now - previous.updatedAt) * previous.rpm) /
                              MINUTE_MS,
                  ),
                  updatedAt: now,
              }
            : { rpm: limit, tokens: capacity, updatedAt: now };

        // A rolling window releases each slot exactly 24 hours after admission.
        // Check both limits before consuming either, including across eviction.
        const admissions = dailyLimit
            ? (previous?.admissions?.filter((time) => time > now - DAY_MS) ??
              [])
            : undefined;
        const dailyWait =
            dailyLimit && admissions && admissions.length >= dailyLimit
                ? admissions[0] + DAY_MS - now
                : 0;
        const minuteWait = ((1 - state.tokens) * MINUTE_MS) / limit;
        const allowed = minuteWait <= 0 && dailyWait === 0;
        const ticket = allowed && active ? crypto.randomUUID() : undefined;
        if (allowed) {
            state.tokens -= 1;
            admissions?.push(now);
            if (ticket) active?.push({ id: ticket, until: now + LEASE_MS });
        }
        this.state = { ...state, admissions, active };
        // A changed rate must survive eviction even when the request was denied.
        if (allowed || limitChanged) {
            const refill = ((capacity - state.tokens) * MINUTE_MS) / limit;
            const expires = admissions?.length
                ? admissions[admissions.length - 1] + DAY_MS
                : 0;
            await this.ctx.storage.put("state", this.state);
            await this.ctx.storage.setAlarm(
                Math.max(now + refill, expires, active?.at(-1)?.until ?? 0) +
                    CLEANUP_GRACE_MS,
            );
        }
        return allowed
            ? { allowed: true, ticket }
            : {
                  allowed: false,
                  daily: dailyWait > 0,
                  retryAfterSeconds: Math.ceil(
                      Math.max(dailyWait, minuteWait) / 1000,
                  ),
              };
    }

    async release(ticket: string) {
        if (!this.state?.active) return;
        this.state.active = this.state.active.filter(
            (job) => job.id !== ticket,
        );
        await this.ctx.storage.put("state", this.state);
    }

    // A distinct named instance shares quotas across all Sandflow models.
    async sandflow(action: SandflowAction) {
        return this.ctx.storage.transaction(async (tx) => {
            const quota = (await tx.get<SandflowQuota>("sandflow")) ?? {
                jobs: [],
                calls: [],
                pauseUntil: 0,
            };
            const now = Date.now();
            const wait = applySandflowLimit(
                quota,
                action,
                now,
                this.env.ENVIRONMENT === "production",
            );
            if (wait === 0) {
                await tx.put("sandflow", quota);
                await tx.setAlarm(
                    Math.max(now + SANDFLOW_LEASE_MS, quota.pauseUntil) +
                        CLEANUP_GRACE_MS,
                );
            }
            return wait;
        });
    }

    async alarm(): Promise<void> {
        this.state = null;
        await this.ctx.storage.deleteAll();
    }
}
