import { UpstreamError } from "@shared/error.ts";
import { validateUserMediaUrl } from "@shared/user-media-url.ts";
import debug from "debug";
import { Input, MP4, QTFF, UrlSource, WEBM } from "mediabunny";

const logOps = debug("pollinations:source-video:ops");

/** Reads a caller's video headers without downloading the whole file. */
export async function readSourceVideo(url: string) {
    const source = validateUserMediaUrl(url);
    if (!source.ok) {
        throw new UpstreamError(400, {
            message: "Provide a publicly accessible source video URL.",
        });
    }

    const deadline = AbortSignal.timeout(8_000);
    const input = new Input({
        formats: [MP4, QTFF, WEBM],
        source: new UrlSource(source.url, {
            requestInit: { redirect: "manual" },
            getRetryDelay: () => null,
            maxCacheSize: 1024 * 1024,
            fetchFn: (url, init) =>
                fetch(url, {
                    ...init,
                    signal: init?.signal
                        ? AbortSignal.any([deadline, init.signal])
                        : deadline,
                }),
        }),
    });
    try {
        const track = await input.getPrimaryVideoTrack();
        const duration = await track?.computeDuration({ skipLiveWait: true });
        if (track && duration && Number.isFinite(duration) && duration > 0) {
            return {
                duration,
                /** Longest track, which can be the soundtrack. */
                fileDuration: await input.computeDuration(undefined, {
                    skipLiveWait: true,
                }),
                width: track.displayWidth,
                height: track.displayHeight,
            };
        }
    } catch {
        logOps("Could not read the source video");
    } finally {
        input.dispose();
    }
    throw new UpstreamError(400, {
        message:
            "Could not read the source video duration. Use a public MP4, MOV, or WebM URL.",
    });
}
