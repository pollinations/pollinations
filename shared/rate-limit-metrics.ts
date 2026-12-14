// Preserve quiet traffic and reduce Analytics Engine writes during bursts.
const EXACT_PER_SECOND = 8;
const BURST_WEIGHT = 100;
let second = -1;
const refusalsByLimiter = new Map<string, number>();

export function sampleWeight(limiter: string) {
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
