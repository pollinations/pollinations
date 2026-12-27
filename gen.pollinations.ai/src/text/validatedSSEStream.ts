type StreamValidator = {
    feed(chunk: Uint8Array): void;
    /** Suppress rejected events while draining the provider stream to usage. */
    readonly suppressOutput?: boolean;
    finish(): void;
    /** The provider reached its protocol's end: a terminal or a failure. */
    readonly ended: boolean;
};

// One event may not grow past this before its separator arrives, so a stream
// without separators cannot fill the Worker's memory.
const MAX_EVENT_CHARS = 4 * 1024 * 1024;

/** Validate whole SSE events before forwarding them, never half a JSON value. */
export function validatedSSEStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    validator: StreamValidator,
    errorEvent: (error: unknown) => Uint8Array<ArrayBuffer>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const encoder = new TextEncoder();
    const reader = body.getReader();
    let pending = "";
    let searchTail: string | undefined;

    function forward(
        chunk: Uint8Array,
        controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>,
        inputEnded = false,
    ) {
        const incoming = decoder.decode(chunk, { stream: true });
        pending += incoming;
        // Only an already scanned long buffer needs an overlap search.
        let search = searchTail === undefined ? pending : searchTail + incoming;
        // CRLF is one newline, not an empty line. Accept all SSE line
        // endings, including separators split between network chunks. A
        // final CR waits for a possible LF unless the input has ended.
        const separator = inputEnded
            ? /(?:\r\n|\n|\r(?!\n)){2}/
            : /(?:\r\n|\n|\r(?!\n|$)){2}/;
        while (true) {
            const boundary = separator.exec(search);
            if (!boundary) {
                if (pending.length > MAX_EVENT_CHARS) {
                    throw new Error("SSE event is too large");
                }
                // A separator is at most four code units. Rescan only the
                // tail that could cross the next chunk. Avoid extra tail
                // allocations for ordinary short events.
                searchTail =
                    pending.length > 4096 ? search.slice(-4) : undefined;
                return;
            }
            const end =
                boundary.index +
                boundary[0].length +
                (searchTail === undefined ? 0 : pending.length - search.length);
            const event = pending.slice(0, end);
            pending = pending.slice(end);
            searchTail = undefined;
            search = pending;
            // The parser holds a trailing CR until the next byte. Complete
            // it for validation only; preserve wire bytes.
            validator.feed(
                encoder.encode(event.endsWith("\r") ? `${event}\n` : event),
            );
            if (!validator.suppressOutput)
                controller.enqueue(encoder.encode(event));
        }
    }

    function finish(
        controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>,
    ) {
        try {
            const tail = encoder.encode(pending + decoder.decode());
            validator.feed(tail);
            validator.finish();
            if (tail.length) controller.enqueue(tail);
        } catch (error) {
            controller.enqueue(errorEvent(error));
        }
        controller.close();
    }

    // Each chunk is validated as soon as it is read, so when the provider's
    // connection fails the validator already knows whether its protocol
    // ended. A reset after that end closes the stream, keeping events not yet
    // read downstream; an unfinished event after the end is dropped.
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
        // Read until something is forwarded: a pull that enqueues nothing is
        // never repeated.
        async pull(controller) {
            const desired = controller.desiredSize;
            while (controller.desiredSize === desired) {
                let result: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>;
                try {
                    result = await reader.read();
                } catch (error) {
                    reader.releaseLock();
                    // A final CR can complete the receipt for an already
                    // rejected item. Keep its failure and usage on reset.
                    try {
                        forward(new Uint8Array(), controller, true);
                    } catch {
                        if (!validator.suppressOutput) throw error;
                    }
                    if (validator.suppressOutput) {
                        finish(controller);
                        return;
                    }
                    if (!validator.ended) throw error;
                    controller.close();
                    return;
                }
                if (result.done) {
                    reader.releaseLock();
                    finish(controller);
                    return;
                }
                try {
                    forward(result.value, controller);
                } catch (error) {
                    reader.cancel(error).catch(() => {});
                    reader.releaseLock();
                    controller.enqueue(errorEvent(error));
                    controller.close();
                    return;
                }
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } finally {
                reader.releaseLock();
            }
        },
    });
}
