import { multipartUploadError } from "./multipart-upload.ts";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const SLASH = 0x2f;
const EQUALS = 0x3d;
// Longest "data:<type>;base64," header and object key looked at.
const MAX_HEADER = 256;
const MAX_KEY = 64;
const DECODE_CHUNK = 64 * 1024;
const BASE64 = new Uint8Array(256);
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
    BASE64[char.charCodeAt(0)] = 1;
// Whitespace a sender may wrap base64 with, raw or as a JSON escape.
const SKIPPED = new Set([0x20, 0x09, 0x0a, 0x0d]);
const SKIPPED_ESCAPES = new Set([0x6e, 0x72, 0x74]); // \n \r \t

type ScanEvent =
    | { kind: "text"; bytes: Uint8Array }
    | { kind: "start"; contentType: string }
    | { kind: "data"; bytes: Uint8Array }
    | { kind: "end" };

const invalidDataUrl = () =>
    multipartUploadError(400, "Invalid inline image data URL");
const latin1 = new TextDecoder("latin1");

// Property names may use JSON escapes such as "im\u0061ge". Decode the raw
// collected string before comparing it to the watched keys.
function decodeKey(raw: string): string {
    if (!raw.includes("\\")) return raw;
    try {
        const decoded = JSON.parse(`"${raw}"`);
        return typeof decoded === "string" ? decoded : raw;
    } catch {
        return raw;
    }
}

/**
 * Splits a JSON body into the bytes it keeps and the decoded content of each
 * base64 data URL that is the value of one of `keys` (directly or in an
 * array). It tracks strings and keys, not the whole structure: the caller
 * parses the rewritten JSON afterwards. Nothing buffers a whole data URL.
 */
async function* scanJson(
    body: AsyncIterable<Uint8Array>,
    keys: string[],
): AsyncGenerator<ScanEvent> {
    let mode: "out" | "string" | "prefix" | "data" = "out";
    let escaped = false;
    // The key that applies to the next value, and the text of the last string.
    let key = "";
    let lastString = "";
    let prefix: number[] = [];
    let header = "";
    const base64 = new Uint8Array(DECODE_CHUNK);
    let base64Size = 0;
    let padding = 0;

    const decode = (bytes: Uint8Array) =>
        new Uint8Array(Buffer.from(latin1.decode(bytes), "base64"));

    for await (const chunk of body) {
        let textStart = 0;
        for (let i = 0; i < chunk.length; i++) {
            const byte = chunk[i];
            if (mode === "out") {
                if (byte === QUOTE) {
                    // The opening quote is held with the prefix until the
                    // string is known not to be a data URL.
                    if (keys.includes(key)) {
                        if (i > textStart)
                            yield {
                                kind: "text",
                                bytes: chunk.slice(textStart, i),
                            };
                        mode = "prefix";
                        prefix = [byte];
                        header = "";
                        escaped = false;
                        textStart = i + 1;
                    } else {
                        mode = "string";
                        lastString = "";
                    }
                } else if (byte === COLON) key = decodeKey(lastString);
                continue;
            }
            if (mode === "string") {
                if (escaped) escaped = false;
                else if (byte === BACKSLASH) escaped = true;
                else if (byte === QUOTE) {
                    mode = "out";
                    continue;
                }
                if (lastString.length < MAX_KEY)
                    lastString += String.fromCharCode(byte);
                continue;
            }
            if (mode === "prefix") {
                prefix.push(byte);
                let isData = true;
                let closed = false;
                if (escaped) {
                    escaped = false;
                    // JSON may escape "/" in "image\/png"; any other escape
                    // means this is not a plain data URL.
                    if (byte === SLASH) header += "/";
                    else isData = false;
                } else if (byte === BACKSLASH) escaped = true;
                else if (byte === QUOTE) {
                    isData = false;
                    closed = true;
                } else header += String.fromCharCode(byte);
                if (
                    isData &&
                    ("data:".startsWith(header) ||
                        header.startsWith("data:")) &&
                    header.length <= MAX_HEADER
                ) {
                    // Parameters such as ";charset=utf-8" are allowed and
                    // dropped, as the image parameters accept them.
                    const match =
                        /^data:([\w.+-]+\/[\w.+-]+)(?:;[\w.+-]+=[^;,]+)*;base64,$/.exec(
                            header,
                        );
                    if (!match) continue;
                    yield {
                        kind: "start",
                        contentType: match[1].toLowerCase(),
                    };
                    mode = "data";
                    base64Size = 0;
                    padding = 0;
                    textStart = i + 1;
                    continue;
                }
                // Not a data URL: pass the held bytes through unchanged.
                yield { kind: "text", bytes: Uint8Array.from(prefix) };
                // Raw, with its escapes: in an array of objects this is a key.
                lastString = String.fromCharCode(
                    ...prefix.slice(1, closed ? -1 : undefined),
                ).slice(0, MAX_KEY);
                textStart = i + 1;
                mode = closed ? "out" : "string";
                continue;
            }
            // mode === "data"
            if (escaped) {
                escaped = false;
                if (SKIPPED_ESCAPES.has(byte)) continue;
                if (byte !== SLASH) throw invalidDataUrl();
            } else if (byte === BACKSLASH) {
                escaped = true;
                continue;
            } else if (byte === QUOTE) {
                if (
                    (base64Size + padding) % 4 === 1 ||
                    (padding && (base64Size + padding) % 4)
                )
                    throw invalidDataUrl();
                if (base64Size)
                    yield {
                        kind: "data",
                        bytes: decode(base64.subarray(0, base64Size)),
                    };
                yield { kind: "end" };
                mode = "out";
                lastString = "";
                textStart = i + 1;
                continue;
            } else if (SKIPPED.has(byte)) continue;
            if (byte === EQUALS) {
                if (++padding > 2) throw invalidDataUrl();
                continue;
            }
            if (!BASE64[byte] || padding) throw invalidDataUrl();
            base64[base64Size++] = byte;
            if (base64Size === DECODE_CHUNK) {
                // Decoding copies, so the buffer is free for the next chunk.
                yield { kind: "data", bytes: decode(base64) };
                base64Size = 0;
            }
        }
        if (mode === "out" || mode === "string") {
            if (textStart < chunk.length)
                yield { kind: "text", bytes: chunk.slice(textStart) };
        }
    }
    // A body cut off inside a string is invalid JSON, which the caller's
    // parser reports; inside a data URL it ends without its "end" event.
}

const JSON_STRING = /"(?:[^"\\]|\\.)*"/y;
const JSON_STRING_VALUE = /\s*:\s*("(?:[^"\\]|\\.)*")/y;

/** The top-level `model` string in the JSON text read so far, if any. */
function topLevelModel(text: string): string | undefined {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === "{" || char === "[") depth++;
        else if (char === "}" || char === "]") depth--;
        else if (char === '"') {
            JSON_STRING.lastIndex = i;
            const string = JSON_STRING.exec(text)?.[0];
            if (!string) return;
            i += string.length - 1;
            if (depth !== 1 || string !== '"model"') continue;
            JSON_STRING_VALUE.lastIndex = i + 1;
            const value = JSON_STRING_VALUE.exec(text)?.[1];
            if (value) return JSON.parse(value);
        }
    }
}

/**
 * Stores each base64 data URL under `keys` with `store`, which must read its
 * bytes to the end, and returns the JSON with each one replaced by its URL.
 * Everything else is copied, up to `maxText` bytes.
 */
export async function rewriteJsonDataUrls(
    body: AsyncIterable<Uint8Array>,
    {
        keys,
        maxFiles,
        maxText,
    }: { keys: string[]; maxFiles: number; maxText: number },
    store: (
        contentType: string,
        bytes: AsyncIterable<Uint8Array>,
    ) => Promise<string>,
): Promise<string> {
    const events = scanJson(body, keys);
    const parts: Uint8Array[] = [];
    let textSize = 0;
    let files = 0;
    async function* fileBytes(): AsyncGenerator<Uint8Array> {
        while (true) {
            const { value, done } = await events.next();
            if (done) throw multipartUploadError(400, "Invalid JSON body");
            if (value.kind === "end") return;
            if (value.kind !== "data") throw invalidDataUrl();
            yield value.bytes;
        }
    }
    try {
        // Leaving the loop early cancels the body.
        for await (const value of events) {
            if (value.kind === "text") {
                textSize += value.bytes.byteLength;
                if (textSize > maxText)
                    throw multipartUploadError(
                        413,
                        `JSON fields other than images exceed ${maxText / 1024 / 1024} MiB`,
                    );
                parts.push(value.bytes);
            } else if (value.kind === "start") {
                if (++files > maxFiles)
                    throw multipartUploadError(400, "Too many images");
                const url = await store(value.contentType, fileBytes());
                parts.push(new TextEncoder().encode(JSON.stringify(url)));
            }
        }
    } catch (error) {
        // The model read so far, to which Gen attributes a refusal.
        const model = topLevelModel(Buffer.concat(parts).toString());
        if (model && error instanceof Error) Object.assign(error, { model });
        throw error;
    }
    return Buffer.concat(parts).toString();
}
