import { UpstreamError } from "@shared/error.ts";
import {
    fetchUserMedia,
    validateUserMediaUrl,
} from "@shared/user-media-url.ts";
import { CustomSource, Input, MP4, QTFF, WEBM } from "mediabunny";

const TRANSFER_TIMEOUT_MS = 120_000;
const INSPECTION_TIMEOUT_MS = 20_000;

export type CheckedVideo = { id: string; size: number; seconds: number };

const refuse = (message: string, cause?: unknown) =>
    new UpstreamError(400, { message, cause });

/**
 * Copies a caller's video into Media as a request input, which an R2 rule
 * deletes after two days, and measures that copy. What is measured here is
 * what the provider receives, whatever the URL serves next time.
 */
export async function copyCheckedVideo(
    media: CloudflareBindings["MEDIA"],
    name: string,
    url: string,
    maxBytes: number,
): Promise<CheckedVideo> {
    const { body, size } = await openVideo(name, url, maxBytes);
    // Random, so no other request can find or replace the copy.
    const id = `i_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
    // The fixed length refuses a source that breaks off or sends more.
    const copy = new FixedLengthStream(size);
    const reader = body.getReader();
    const writer = copy.writable.getWriter();
    // A source that breaks off is the caller's error, not a storage outage.
    let sourceBroke = false;
    const send = async () => {
        let sent = 0;
        for (;;) {
            const { done, value } = await reader.read().catch((cause) => {
                sourceBroke = true;
                throw cause;
            });
            sent += value?.length ?? 0;
            sourceBroke = done ? sent !== size : sent > size;
            if (done) break;
            await writer.write(value);
        }
        await writer.close();
    };
    // storeInput below reports a failed copy.
    send().catch((cause) =>
        Promise.allSettled([writer.abort(cause), reader.cancel(cause)]),
    );
    await media
        .storeInput(id, copy.readable, size, "application/octet-stream")
        .catch((cause: unknown) => {
            if (sourceBroke)
                throw refuse(
                    `${name} broke off before it was complete. Check that its URL serves the whole file.`,
                    cause,
                );
            throw new UpstreamError(503, {
                message: `Could not store ${name}. Try again.`,
                cause,
            });
        });
    return { id, size, seconds: await measure(media, name, id, size) };
}

async function openVideo(name: string, url: string, maxBytes: number) {
    const source = validateUserMediaUrl(url);
    if (!source.ok)
        throw refuse(
            `${name} must be a public HTTP(S) URL without credentials`,
        );
    const response = await fetchUserMedia(
        source.url,
        AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    ).catch(() => undefined);
    const size = Number(response?.headers.get("content-length"));
    if (response?.ok && response.body && size > 0 && size <= maxBytes)
        return { body: response.body, size };
    await response?.body?.cancel();
    if (!response?.ok)
        throw refuse(`Failed to fetch ${name} from ${source.url.hostname}`);
    throw refuse(
        size
            ? `${name} must be ${maxBytes / 1024 / 1024} MB or smaller.`
            : `The server of ${name} must send its size in a Content-Length header.`,
    );
}

/**
 * Seconds from the first to the last frame or sound of any track, read from
 * the samples: the length a header states can be wrong.
 */
async function measure(
    media: CloudflareBindings["MEDIA"],
    name: string,
    id: string,
    size: number,
): Promise<number> {
    const deadline = Date.now() + INSPECTION_TIMEOUT_MS;
    const input = new Input({
        formats: [MP4, QTFF, WEBM],
        source: new CustomSource({
            getSize: () => size,
            read: async (start, end) => {
                if (Date.now() > deadline) throw new Error("Timed out");
                const part = await media.get(id, `bytes=${start}-${end - 1}`);
                if (!part) throw new Error("The stored video disappeared");
                return new Uint8Array(await part.arrayBuffer());
            },
            prefetchProfile: "network",
            maxCacheSize: 1024 * 1024,
        }),
    });
    let cause: unknown;
    try {
        if (await input.getPrimaryVideoTrack()) {
            const seconds =
                (await input.computeDuration(undefined, {
                    skipLiveWait: true,
                })) - Math.max(0, await input.getFirstTimestamp());
            if (Number.isFinite(seconds) && seconds > 0) return seconds;
        }
    } catch (error) {
        cause = error;
    } finally {
        input.dispose();
    }
    throw refuse(
        `Could not read the length of ${name}. Use an MP4, MOV, or WebM video.`,
        cause,
    );
}
