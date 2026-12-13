type StreamValidator = {
    feed(chunk: Uint8Array): void;
    finish(): void;
};

/** Maximum buffered size of a single incomplete SSE event before aborting. */
export const MAX_SSE_EVENT_CHARS = 4 * 1024 * 1024;

/** Validate whole SSE events before forwarding them, never half a JSON value. */
export function validatedSSEStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    validator: StreamValidator,
    errorEvent: (error: unknown) => Uint8Array<ArrayBuffer>,
    maxEventChars: number = MAX_SSE_EVENT_CHARS,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const encoder = new TextEncoder();
    let pending = "";
    let searchTail: string | undefined;

    return body.pipeThrough(
        new TransformStream({
            transform(chunk, controller) {
                const incoming = decoder.decode(chunk, { stream: true });
                pending += incoming;
                // Only an already scanned long buffer needs an overlap search.
                let search =
                    searchTail === undefined ? pending : searchTail + incoming;
                try {
                    // CRLF is one newline, not an empty line. Accept all SSE line
                    // endings, including separators split between network chunks.
                    while (true) {
                        const boundary = /(?:\r\n|\n|\r(?!\n|$)){2}/.exec(
                            search,
                        );
                        if (!boundary) {
                            if (pending.length > maxEventChars) {
                                pending = "";
                                searchTail = undefined;
                                throw new Error(
                                    `SSE event exceeded maximum buffer size (${maxEventChars} chars)`,
                                );
                            }
                            // A separator is at most four code units. Rescan
                            // only the tail that could cross the next chunk.
                            // Avoid extra tail allocations for ordinary short events.
                            searchTail =
                                pending.length > 4096
                                    ? search.slice(-4)
                                    : undefined;
                            break;
                        }
                        const end =
                            boundary.index +
                            boundary[0].length +
                            (searchTail === undefined
                                ? 0
                                : pending.length - search.length);
                        const event = pending.slice(0, end);
                        pending = pending.slice(end);
                        searchTail = undefined;
                        search = pending;
                        // The parser holds a trailing CR until the next byte.
                        // Complete it for validation only; preserve wire bytes.
                        validator.feed(
                            encoder.encode(
                                event.endsWith("\r") ? `${event}\n` : event,
                            ),
                        );
                        controller.enqueue(encoder.encode(event));
                    }
                } catch (error) {
                    controller.enqueue(errorEvent(error));
                    controller.terminate();
                }
            },
            flush(controller) {
                try {
                    const remaining = pending + decoder.decode();
                    if (remaining.length > maxEventChars) {
                        throw new Error(
                            `SSE event exceeded maximum buffer size (${maxEventChars} chars)`,
                        );
                    }
                    const tail = encoder.encode(remaining);
                    validator.feed(tail);
                    validator.finish();
                    if (tail.length) controller.enqueue(tail);
                } catch (error) {
                    controller.enqueue(errorEvent(error));
                }
            },
        }),
    );
}
