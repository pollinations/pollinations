/** One Analytics Engine point per refusal. All labels are deployment constants,
 * registered route patterns or Cloudflare metadata, never request inputs.
 * Group by blob1 (service), blob2 (route), blob3 (limiter), blob4 (colo)
 * and sum _sample_interval to account for Analytics Engine sampling. */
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
    try {
        const colo = request.cf?.colo;
        env.REFUSAL_METRICS.writeDataPoint({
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
