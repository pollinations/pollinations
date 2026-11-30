import { DurableObject, RpcTarget } from "cloudflare:workers";

const MINUTE_MS = 60_000;
// Avoid waking high-RPM buckets immediately after they refill.
const CLEANUP_GRACE_MS = 5 * MINUTE_MS;

type RateLimitState = {
    rpm: number;
    tokens: number;
    updatedAt: number;
};

// The runtime disposes the lease when its request disconnects, including a
// Worker termination before the normal completion path can release the slot.
class TextSlot extends RpcTarget {
    #release: (() => void) | undefined;

    constructor(release: () => void) {
        super();
        this.#release = release;
    }

    release(): void {
        this.#release?.();
        this.#release = undefined;
    }

    [Symbol.dispose](): void {
        this.release();
    }
}

/** A persistent token bucket per named policy and identity. */
export class CommunityModelRateLimiter extends DurableObject<CloudflareBindings> {
    private state: RateLimitState | null = null;

    constructor(ctx: DurableObjectState, env: CloudflareBindings) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.state =
                (await ctx.storage.get<RateLimitState>("state")) ?? null;
        });
    }

    private activeTextSlots = 0;

    acquireTextSlot(limit: number) {
        if (this.activeTextSlots >= limit) return null;
        this.activeTextSlots++;
        return new TextSlot(() => {
            this.activeTextSlots--;
        });
    }

    async check(
        limit: number,
        units = 1,
        burst = limit,
    ): Promise<
        { allowed: true } | { allowed: false; retryAfterSeconds: number }
    > {
        const now = Date.now();
        const capacity = Math.max(1, burst);
        // A supported request larger than the burst consumes one full bucket.
        const cost = Math.min(capacity, Math.max(1, units));
        const previous = this.state;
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

        if (state.tokens < cost) {
            this.state = state;
            // Persist a changed rate even when this request is denied; otherwise
            // eviction could restore the old refill rate and grant tokens early.
            if (limitChanged) {
                await this.ctx.storage.put("state", state);
                await this.ctx.storage.setAlarm(
                    now +
                        ((capacity - state.tokens) * MINUTE_MS) / limit +
                        CLEANUP_GRACE_MS,
                );
            }
            return {
                allowed: false,
                retryAfterSeconds: Math.max(
                    1,
                    Math.ceil(
                        ((cost - state.tokens) * MINUTE_MS) / limit / 1000,
                    ),
                ),
            };
        }

        state.tokens -= cost;
        this.state = state;
        await this.ctx.storage.put("state", state);
        await this.ctx.storage.setAlarm(
            now +
                ((capacity - state.tokens) * MINUTE_MS) / limit +
                CLEANUP_GRACE_MS,
        );
        return { allowed: true };
    }

    async alarm(): Promise<void> {
        this.state = null;
        await this.ctx.storage.deleteAll();
    }
}
