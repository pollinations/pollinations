const CHUNK_BYTES = 256 * 1024;

/**
 * The request body and content type `fetch` would send for a form, written
 * out as the provider reads it. Given the form itself, workerd first builds
 * the whole body in memory, briefly holding two more copies of an upload.
 */
export function streamForm(form: FormData): {
    body: ReadableStream<Uint8Array>;
    contentType: string;
} {
    const boundary = `----pollinations${crypto.randomUUID()}`;
    const encoder = new TextEncoder();
    const parts: (Uint8Array | File)[] = [];
    for (const [name, value] of form as unknown as Iterable<
        [string, string | File]
    >) {
        let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuoted(name)}"`;
        if (typeof value === "string") {
            parts.push(encoder.encode(`${head}\r\n\r\n${value}\r\n`));
            continue;
        }
        head += `; filename="${escapeQuoted(value.name)}"\r\nContent-Type: ${value.type || "application/octet-stream"}`;
        parts.push(
            encoder.encode(`${head}\r\n\r\n`),
            value,
            encoder.encode("\r\n"),
        );
    }
    parts.push(encoder.encode(`--${boundary}--`));

    // A known length keeps Content-Length on the request.
    const { readable, writable } = new FixedLengthStream(
        parts.reduce(
            (total, part) =>
                total + (part instanceof File ? part.size : part.byteLength),
            0,
        ),
    );
    // A failed read fails the request through the stream. A provider that
    // answers before reading everything stops the writes, which is fine.
    writeParts(parts, writable).catch(() => {});
    return {
        body: readable,
        contentType: `multipart/form-data; boundary=${boundary}`,
    };
}

async function writeParts(
    parts: (Uint8Array | File)[],
    writable: WritableStream<Uint8Array>,
): Promise<void> {
    const writer = writable.getWriter();
    try {
        for (const part of parts) {
            if (!(part instanceof File)) {
                await writer.write(part);
                continue;
            }
            // Slices, because File.stream() copies the whole file at once.
            for (let start = 0; start < part.size; start += CHUNK_BYTES) {
                const chunk = part.slice(start, start + CHUNK_BYTES);
                await writer.write(new Uint8Array(await chunk.arrayBuffer()));
            }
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
