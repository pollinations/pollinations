/** Milliseconds left before a deadline; throws `onTimeout()` once it passes. */
export function remainingMs(deadline: number, onTimeout: () => Error): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw onTimeout();
    return remaining;
}
