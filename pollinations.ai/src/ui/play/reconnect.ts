// A dropped connection rejects fetch with a TypeError: "Failed to fetch" in
// Chrome, "Load failed" in Safari, "NetworkError…" in Firefox. An HTTP error
// answer is a different error and is never resent.
export function isConnectionDropped(error: unknown): boolean {
    return (
        error instanceof TypeError &&
        /failed to fetch|load failed|network ?error/i.test(error.message)
    );
}

// A phone that locks its screen suspends the page and drops the request, so
// reconnect once the visitor is back rather than while the network is down.
const pageVisible = () =>
    new Promise<void>((resolve) => {
        const check = () => {
            if (document.visibilityState !== "visible") return;
            document.removeEventListener("visibilitychange", check);
            resolve();
        };
        document.addEventListener("visibilitychange", check);
        check();
    });

export type ReconnectOptions = {
    /** Total tries, the first one included. */
    attempts?: number;
    /** Before each retry, with the number of the try about to start. */
    onRetry?: (attempt: number, attempts: number) => void;
};

/**
 * Resends a request whose connection dropped. Gen joins an identical request to
 * the generation still running, or returns its cached file, so a reconnect is
 * billed once. Keeps going after the calling component unmounts.
 */
export async function reconnect<T>(
    send: () => Promise<T>,
    { attempts = 3, onRetry }: ReconnectOptions = {},
): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await send();
        } catch (error) {
            if (!isConnectionDropped(error) || attempt === attempts)
                throw error;
            onRetry?.(attempt + 1, attempts);
            await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
            await pageVisible();
        }
    }
}
