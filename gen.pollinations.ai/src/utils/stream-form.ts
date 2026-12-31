const CHUNK_BYTES = 256 * 1024;

/** A file written as it is sent. `size` is the exact total of its chunks. */
export type StreamedFile = {
    name: string;
    type: string;
    size: number;
    chunks: () => AsyncIterable<Uint8Array>;
};

/**
 * The request body and content type `fetch` would send for a form, written
 * out as the provider reads it. Given the form itself, workerd first builds
 * the whole body in memory, briefly holding two more copies of an upload.
 */
export function streamForm(
    form: FormData | Iterable<[string, string | StreamedFile]>,
): {
    body: ReadableStream<Uint8Array>;
    contentType: string;
} {
    const boundary = `----pollinations${crypto.randomUUID()}`;
    const encoder = new TextEncoder();
    const parts: (Uint8Array | StreamedFile)[] = [];
    for (const [name, value] of form as unknown as Iterable<
        [string, string | File | StreamedFile]
    >) {
        let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuoted(name)}"`;
        if (typeof value === "string") {
            parts.push(encoder.encode(`${head}\r\n\r\n${value}\r\n`));
            continue;
        }
        head += `; filename="${escapeQuoted(value.name)}"\r\nContent-Type: ${value.type || "application/octet-stream"}`;
        parts.push(
            encoder.encode(`${head}\r\n\r\n`),
            value instanceof File
                ? {
                      name: value.name,
                      type: value.type,
                      size: value.size,
                      chunks: () => fileChunks(value),
                  }
                : value,
            encoder.encode("\r\n"),
        );
    }
    parts.push(encoder.encode(`--${boundary}--`));

    return {
        body: streamParts(parts),
        contentType: `multipart/form-data; boundary=${boundary}`,
    };
}

/** Writes files and bytes, in order, as one body. */
export function streamParts(
    parts: (Uint8Array | StreamedFile)[],
): ReadableStream<Uint8Array> {
    // A known length keeps Content-Length on the request.
    const { readable, writable } = new FixedLengthStream(
        parts.reduce(
            (total, part) =>
                total +
                (part instanceof Uint8Array ? part.byteLength : part.size),
            0,
        ),
    );
    // A failed read fails the request through the stream. A provider that
    // answers before reading everything stops the writes, which is fine.
    writeParts(parts, writable).catch(() => {});
    return readable;
}

// Slices, because File.stream() copies the whole file at once.
async function* fileChunks(file: File): AsyncGenerator<Uint8Array> {
    for (let start = 0; start < file.size; start += CHUNK_BYTES)
        yield new Uint8Array(
            await file.slice(start, start + CHUNK_BYTES).arrayBuffer(),
        );
}

async function writeParts(
    parts: (Uint8Array | StreamedFile)[],
    writable: WritableStream<Uint8Array>,
): Promise<void> {
    const writer = writable.getWriter();
    try {
        for (const part of parts) {
            if (part instanceof Uint8Array) await writer.write(part);
            else
                for await (const chunk of part.chunks())
                    await writer.write(chunk);
        }
        await writer.close();
    } catch (error) {
        await writer.abort(error);
    }
}

function escapeQuoted(value: string): string {
    if (value.endsWith("\\"))
        throw new TypeError("Name or filename can't end with backslash");
    return value
        .replace(/\\/g, "\\\\")
        .replace(/\r/g, "%0D")
        .replace(/\n/g, "%0A")
        .replace(/"/g, "%22");
}
