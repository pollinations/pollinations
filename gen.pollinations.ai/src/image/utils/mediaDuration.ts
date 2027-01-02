import {
    fetchUserMedia,
    validateUserMediaUrl,
} from "@shared/user-media-url.ts";
import { ALL_FORMATS, Input, UrlSource } from "mediabunny";

const READ_TIMEOUT_MS = 8_000;
// The most clips any model accepts. Longer lists are refused later, so they
// must not make us fetch every URL first.
const MAX_CLIPS = 10;

/**
 * Length in seconds of a caller's public video or audio file, read from its
 * container with range requests. Undefined when it cannot be read in time.
 */
export async function readMediaDuration(
    url: string,
    kind: "video" | "audio",
): Promise<number | undefined> {
    const source = validateUserMediaUrl(url);
    if (!source.ok) return undefined;
    const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
    const input = new Input({
        formats: ALL_FORMATS,
        source: new UrlSource(source.url, {
            getRetryDelay: () => null,
            maxCacheSize: 1024 * 1024,
            fetchFn: (_url, init) =>
                fetchUserMedia(
                    source.url,
                    init?.signal
                        ? AbortSignal.any([deadline, init.signal])
                        : deadline,
                    init?.headers,
                ),
        }),
    });
    try {
        const track =
            kind === "video"
                ? await input.getPrimaryVideoTrack()
                : await input.getPrimaryAudioTrack();
        const duration = await track?.computeDuration({ skipLiveWait: true });
        return duration && Number.isFinite(duration) && duration > 0
            ? duration
            : undefined;
    } catch {
        return undefined;
    } finally {
        input.dispose();
    }
}

/** Total length of every file, or undefined when one is unreadable. */
export async function totalMediaDuration(
    urls: string[] | undefined,
    kind: "video" | "audio",
): Promise<number | undefined> {
    if (!urls?.length || urls.length > MAX_CLIPS) return undefined;
    // A repeated clip is billed twice but only needs one probe.
    const probes = new Map(
        [...new Set(urls)].map((url) => [url, readMediaDuration(url, kind)]),
    );
    const lengths = await Promise.all(urls.map((url) => probes.get(url)));
    let total = 0;
    for (const length of lengths) {
        if (!length) return undefined;
        total += length;
    }
    return total;
}
