import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";
import { hashIp, stripIPv4MappedPrefix } from "./client-ip.ts";

// Preserve quiet traffic and reduce Analytics Engine writes during bursts.
const EXACT_PER_SECOND = 8;
const BURST_WEIGHT = 100;
let second = -1;
const refusalsByLimiter = new Map<string, number>();

function sampleWeight(limiter: string) {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) {
        second = now;
        refusalsByLimiter.clear();
    }
    const refusals = refusalsByLimiter.get(limiter) ?? 0;
    const weight = refusals < EXACT_PER_SECOND ? 1 : BURST_WEIGHT;
    if (weight === 1) refusalsByLimiter.set(limiter, refusals + 1);
    return weight === 1 || Math.random() < 1 / weight ? weight : 0;
}

/** Labels are registered routes, deployment constants and Cloudflare metadata. */
export function writeRateLimitRefusal(
    env: {
        REFUSAL_METRICS?: AnalyticsEngineDataset;
        REFUSAL_SERVICE?: string;
    },
    request: Request,
    routePattern: string,
    limiter: string,
) {
    if (!env.REFUSAL_METRICS || !env.REFUSAL_SERVICE) return;
    const weight = sampleWeight(limiter);
    if (!weight) return;
    try {
        const colo = request.cf?.colo;
        env.REFUSAL_METRICS.writeDataPoint({
            doubles: [weight],
            indexes: [`${env.REFUSAL_SERVICE}:${limiter}`],
            blobs: [
                env.REFUSAL_SERVICE,
                routePattern,
                limiter,
                typeof colo === "string" ? colo : "unknown",
            ],
        });
    } catch {
        // Metrics are best effort. Preserve the refusal if the binding fails.
    }
}

// A limiter can refuse an attempt that ultimately succeeds. Count the final
// response separately, with zero weight in existing limiter totals.
export const recordDenial = createMiddleware<{
    Bindings: {
        REFUSAL_METRICS?: AnalyticsEngineDataset;
        REFUSAL_SERVICE?: string;
        BETTER_AUTH_SECRET: string;
    };
    Variables: { requestId: string };
}>(async (c, next) => {
    await next();
    const status = c.res.status;
    if (status !== 401 && status !== 403 && status !== 429) return;
    const { REFUSAL_METRICS, REFUSAL_SERVICE, BETTER_AUTH_SECRET } = c.env;
    if (!REFUSAL_METRICS || !REFUSAL_SERVICE) return;
    const label = `response:${status}`;
    const weight = sampleWeight(label);
    if (!weight) return;
    try {
        const ip = c.req.header("cf-connecting-ip");
        const ipHash =
            ip && BETTER_AUTH_SECRET
                ? await hashIp(stripIPv4MappedPrefix(ip), BETTER_AUTH_SECRET)
                : undefined;
        // Gen's proxy catch-all can follow the actual endpoint.
        const route = matchedRoutes(c).findLast(
            ({ path }) => path !== "/*" && path !== "*",
        );
        const colo = c.req.raw.cf?.colo;
        REFUSAL_METRICS.writeDataPoint({
            indexes: [`${REFUSAL_SERVICE}:${label}`],
            blobs: [
                REFUSAL_SERVICE,
                route?.path ?? "/*",
                label,
                typeof colo === "string" ? colo : "unknown",
                c.var.requestId,
                ipHash ?? "",
            ],
            doubles: [0, status, weight],
        });
    } catch {
        // A telemetry failure must never replace a denial.
    }
});
