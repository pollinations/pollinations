/**
 * A client retrying a refused request in a loop sends the same refusal again
 * and again. Only the first of these is recorded each minute, per API key,
 * model and refusal code; the next recorded row counts the skipped ones in
 * `suppressedRefusals`.
 *
 * Approximate and low: a loop that stops never reports its last skipped
 * repeats, and counting per Cloudflare location without locking can
 * undercount concurrent ones.
 */
const WINDOW_MS = 60_000;
/** Keep the count after the window closes, for the next recorded row. */
const KEEP_SECONDS = 3600;

/**
 * Returns how many repeats the row to record stands in for, or `undefined`
 * when this refusal is itself a repeat and its row is skipped. Never throws:
 * a cache failure records the refusal.
 */
export async function recordRefusalRow(
    origin: string,
    id: string,
    now = Date.now(),
): Promise<number | undefined> {
    try {
        const cache = await caches.open("refusal-telemetry");
        const key = new Request(
            new URL(`/__refusal/${encodeURIComponent(id)}`, origin),
        );
        const stored = await cache.match(key);
        const { until = 0, skipped = 0 }: { until?: number; skipped?: number } =
            stored ? await stored.json() : {};
        const repeat = until > now;
        await cache.put(
            key,
            Response.json(
                repeat
                    ? { until, skipped: skipped + 1 }
                    : { until: now + WINDOW_MS, skipped: 0 },
                { headers: { "Cache-Control": `max-age=${KEEP_SECONDS}` } },
            ),
        );
        return repeat ? undefined : skipped;
    } catch {
        // Dedup is best effort: when the cache fails, record the refusal.
        return 0;
    }
}
