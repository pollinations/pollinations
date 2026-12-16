import { UpstreamError } from "@shared/error.ts";
import type { CommunityModelRateLimiter } from "../durable-objects/CommunityModelRateLimiter.ts";
import { sleep } from "../image/util.ts";

const MINUTE = 60_000;
// A fixed lease bounds polling even when the provider never recovers.
export const SANDFLOW_LEASE_MS = 30 * MINUTE;

// Separate namespaces: production + staging + one local runner together
// reserve 16 starts, 40 active jobs and 100 requests per rolling minute.
const production = { starts: 12, freeStarts: 8, active: 32, calls: 76 };
const nonProduction = { starts: 2, freeStarts: 2, active: 4, calls: 12 };

export type SandflowQuota = {
    jobs: {
        user: string;
        model: string;
        paid: boolean;
        ticket: string;
        startUntil: number;
        activeUntil: number;
    }[];
    calls: number[];
    pauseUntil: number;
};

export type SandflowAction =
    | {
          kind: "start" | "upload";
          ticket: string;
          user: string;
          model: string;
          paid: boolean;
      }
    | { kind: "request" | "submit" | "finish"; ticket: string }
    | { kind: "backoff"; until: number };

// Called atomically on one provider-wide object. A positive result is the
// wait in milliseconds. Null means the job no longer holds a slot.
export function applySandflowLimit(
    state: SandflowQuota,
    action: SandflowAction,
    now: number,
    isProduction: boolean,
) {
    if (action.kind === "backoff") {
        state.pauseUntil = Math.max(state.pauseUntil, action.until);
        return 0;
    }
    const job = state.jobs.find((j) => j.ticket === action.ticket);
    if (action.kind === "finish") {
        if (job && job.activeUntil > 0) {
            job.activeUntil = 0;
            job.startUntil = Math.min(job.startUntil, now + MINUTE);
        }
        return 0;
    }

    const limits = isProduction ? production : nonProduction;
    state.calls = state.calls.filter((time) => time > now - MINUTE);
    state.jobs = state.jobs.filter(
        (j) => j.activeUntil > now || j.startUntil > now,
    );
    const availableAt = Math.max(
        state.pauseUntil,
        state.calls.length >= limits.calls ? state.calls[0] + MINUTE : 0,
    );
    if (availableAt > now) return availableAt - now;

    if ("user" in action) {
        // A free model holds its slot until both the minute and the job end.
        if (!action.paid) {
            const previous = state.jobs.find(
                (j) => j.user === action.user && j.model === action.model,
            );
            if (previous)
                return previous.startUntil > now
                    ? Math.min(MINUTE, previous.startUntil - now)
                    : 5_000;
        }
        const starts = state.jobs.filter((j) => j.startUntil > now);
        const account = starts.filter((j) => j.user === action.user);
        const free = starts.filter((j) => !j.paid);
        const blocked =
            account.length >= 2
                ? account
                : starts.length >= limits.starts
                  ? starts
                  : !action.paid && free.length >= limits.freeStarts
                    ? free
                    : [];
        if (blocked.length)
            return Math.min(MINUTE, ...blocked.map((j) => j.startUntil - now));
        const active = state.jobs.filter((j) => j.activeUntil > now);
        if (
            active.length >= limits.active ||
            active.filter((j) => j.user === action.user).length >= 2
        )
            return 5_000;
        // Hold the start through file uploads, then measure from the actual POST.
        state.jobs.push({
            ticket: action.ticket,
            user: action.user,
            model: action.model,
            paid: action.paid,
            startUntil:
                now + (action.kind === "upload" ? SANDFLOW_LEASE_MS : MINUTE),
            activeUntil: now + SANDFLOW_LEASE_MS,
        });
    } else {
        if (!job || job.activeUntil <= now) return null;
        if (action.kind === "submit") job.startUntil = now + MINUTE;
    }
    state.calls.push(now);
    return 0;
}

export function createSandflowLimits(
    env: Pick<
        CloudflareBindings,
        "COMMUNITY_MODEL_RATE_LIMITER" | "ENVIRONMENT"
    >,
    user: string,
    model: string,
    onRetryAfter?: (seconds: number) => void,
) {
    const namespace = env.COMMUNITY_MODEL_RATE_LIMITER;
    const stub = namespace.get(
        namespace.idFromName("provider:sandflow"),
    ) as DurableObjectStub<CommunityModelRateLimiter>;
    const ticket = crypto.randomUUID();
    const deadline = Date.now() + SANDFLOW_LEASE_MS;
    return {
        deadline,
        async start(kind: "upload" | "start" = "start", paid = false) {
            const wait = await stub.sandflow({
                kind,
                ticket,
                user,
                model,
                paid,
            });
            if (!wait) return;
            onRetryAfter?.(Math.ceil(wait / 1000));
            throw new UpstreamError(429, {
                errorCode: "community_model_rate_limit",
                message:
                    "Sandflow capacity reached. Each account gets one start per minute and one active job per free model. Across Sandflow, the limits are two starts per minute and two active jobs.",
            });
        },
        async request(kind: "submit" | "request" = "request") {
            // Jobs already submitted can be billed even if polling stops.
            for (;;) {
                const wait = await stub.sandflow({ kind, ticket });
                if (wait === null || Date.now() + wait >= deadline)
                    throw new UpstreamError(503, {
                        message: "Sandflow job reservation expired.",
                    });
                if (!wait) return;
                await sleep(wait);
            }
        },
        async backoff(response: Response) {
            const value = response.headers.get("Retry-After")?.trim() ?? "";
            const now = Date.now();
            const until = /^\d+$/.test(value)
                ? now + Number(value) * 1000
                : Date.parse(value);
            await stub.sandflow({
                kind: "backoff",
                until:
                    Number.isFinite(until) && until > now
                        ? until
                        : now + MINUTE,
            });
        },
        async finish() {
            await stub.sandflow({ kind: "finish", ticket });
        },
    };
}
