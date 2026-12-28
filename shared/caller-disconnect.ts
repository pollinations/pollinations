/**
 * When each request's caller left, keyed by the request's AbortSignal: the one
 * record of it. A request rebuilt with `new Request(request, ...)`, or a nested
 * dispatch that passes `signal` on, keeps the same signal, so it reads the
 * original time. Cloudflare's 30 s of background work after a disconnect count
 * from it.
 */
const leftAt = new WeakMap<AbortSignal, number>();

/** Records that the caller has left, unless an earlier time is recorded. */
export function noteDisconnect(signal: AbortSignal): void {
    if (!leftAt.has(signal)) leftAt.set(signal, Date.now());
}

/** Records when the signal aborts, or now if it already has. */
export function watchDisconnect(signal: AbortSignal): void {
    if (signal.aborted) noteDisconnect(signal);
    else
        signal.addEventListener("abort", () => noteDisconnect(signal), {
            once: true,
        });
}

/** When the caller of the request with this signal left, if it has. */
export const disconnectedAt = (signal: AbortSignal): number | undefined =>
    leftAt.get(signal);
