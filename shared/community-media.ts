import { Buffer } from "node:buffer";
import { z } from "zod";
import { normalizeCommunityAssetUrl } from "./community-endpoint-urls.ts";
import { COMMUNITY_ENDPOINT_TIMEOUT_MS } from "./community-endpoints.ts";
import { UpstreamError } from "./error.ts";
import type { OpenAIImageUsage } from "./registry/usage-headers.ts";
import { readResponseBytes, readResponseText } from "./response-bytes.ts";

export const MAX_COMMUNITY_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_COMMUNITY_VIDEO_BYTES = 20 * 1024 * 1024;
// A JSON envelope carrying a 20 MB base64 clip is at most ~28 MB; leave a
// small amount of room for the envelope while still bounding provider output.
export const MAX_COMMUNITY_MEDIA_RESPONSE_BYTES =
    Math.ceil((MAX_COMMUNITY_VIDEO_BYTES * 4) / 3) + 64 * 1024;

const CommunityVideoUsageSchema = z.object({
    usage: z.object({ duration: z.number().positive().nullish() }).nullish(),
});

/** Prefer reported seconds; a validated request duration is the fallback. */
export function communityVideoSeconds(
    body: unknown,
    requestedDuration?: number,
): number {
    const result = CommunityVideoUsageSchema.safeParse(body);
    const duration = result.success
        ? (result.data.usage?.duration ?? requestedDuration)
        : undefined;
    // Never bill more than the requested duration (or the 120-second API
    // maximum) plus 1 second of frame rounding: 81 frames at 16 fps is 5.06 s.
    if (duration === undefined || duration > (requestedDuration ?? 120) + 1) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community video endpoint returned invalid, missing or excessive usage.duration; report generated seconds in usage.duration or supply a request duration",
        });
    }
    return duration;
}

// Usage ceilings for the community endpoints' self-reported usage. The shared
// OpenAI-compatible adapters call them for community rows only; first-party
// providers are trusted to report their own usage.

/** Never bill more than a token per input byte plus 64 per input. */
export function assertCommunityEmbeddingTokens(
    inputs: string[],
    promptTokens: number,
): void {
    const limit = inputs.reduce(
        (sum, input) => sum + Buffer.byteLength(input) + 64,
        0,
    );
    if (promptTokens > limit) {
        throw UpstreamError.fromProvider(502, {
            message: `Community embedding endpoint reported ${promptTokens} prompt tokens, more than its input can hold (${limit})`,
        });
    }
}

/**
 * Never bill more than a token per prompt byte plus 1,024, 65,536 per input
 * image, and one per 8x8 output patch (counting at least 1024x1024, for
 * endpoints that upscale, and at most 4096x4096).
 */
export function assertCommunityImageUsage(
    usage: OpenAIImageUsage,
    prompt: string,
    {
        width,
        height,
        imageCount,
    }: Record<"width" | "height" | "imageCount", number>,
): void {
    const { text_tokens, image_tokens } = usage.input_tokens_details;
    const outputPixels = Math.min(
        4096 ** 2,
        Math.max(1024 ** 2, width * height),
    );
    if (
        text_tokens > Buffer.byteLength(prompt) + 1024 ||
        image_tokens > imageCount * 65_536 ||
        usage.output_tokens > outputPixels / 64
    ) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community image endpoint reported more tokens than this request can use",
        });
    }
}

/**
 * Never bill more than the upload's measured duration (or, when it cannot be
 * read, what its size holds at 2 kbit/s), at most 24 hours, plus one
 * 30-second whisper window.
 */
export function assertCommunityTranscriptionSeconds(
    seconds: number,
    measuredSeconds: number,
    fileBytes: number,
): void {
    const uploadSeconds = measuredSeconds || fileBytes / 250;
    if (seconds > Math.min(uploadSeconds, 86_400) + 30) {
        throw UpstreamError.fromProvider(502, {
            message: `Community transcription endpoint reported ${seconds} seconds, more than the uploaded audio holds`,
        });
    }
}

/**
 * Pull the first usable image out of an OpenAI images response: inline base64
 * when present, otherwise the URL it points at, fetched under the shared
 * timeout and size cap.
 *
 * Returns null when the body carries no usable image, so each caller can
 * phrase that in its own words. A URL that is unsafe, unreachable, or oversized
 * throws UpstreamError(502) — the gen funnel renders that status directly, and the
 * enter probe flattens it to a 400 with the same message.
 */
export async function firstCommunityImageBytes(
    body: unknown,
    endpointBaseUrl: string,
): Promise<Uint8Array | null> {
    if (
        !body ||
        typeof body !== "object" ||
        !("data" in body) ||
        !Array.isArray(body.data)
    ) {
        return null;
    }
    for (const image of body.data) {
        if (!image || typeof image !== "object") continue;
        if (
            "b64_json" in image &&
            typeof image.b64_json === "string" &&
            image.b64_json.length > 0
        ) {
            return decodeCommunityBase64(image.b64_json);
        }
        if (
            "url" in image &&
            typeof image.url === "string" &&
            image.url.length > 0
        ) {
            return fetchCommunityImageBytes(image.url, endpointBaseUrl);
        }
    }
    return null;
}

/**
 * Read one completed clip from the synchronous community video contract.
 * Publishers return OpenAI-images-style `data` with either `b64_json` or a
 * downloadable URL.
 */
export async function firstCommunityVideoBytes(
    body: unknown,
    endpointBaseUrl: string,
): Promise<Uint8Array | null> {
    if (
        !body ||
        typeof body !== "object" ||
        !("data" in body) ||
        !Array.isArray(body.data)
    ) {
        return null;
    }
    for (const video of body.data) {
        if (!video || typeof video !== "object") continue;
        if (
            "b64_json" in video &&
            typeof video.b64_json === "string" &&
            video.b64_json.length > 0
        ) {
            // Base64 expands bytes by roughly 4/3. Reject oversized inline
            // payloads before decoding so an untrusted endpoint cannot force a
            // much larger temporary allocation inside the Worker.
            if (
                video.b64_json.length >
                Math.ceil((MAX_COMMUNITY_VIDEO_BYTES * 4) / 3) + 128
            ) {
                throw UpstreamError.fromProvider(502, {
                    message: "Endpoint video is larger than 20 MB",
                });
            }
            const bytes = decodeCommunityBase64(video.b64_json);
            if (!bytes) continue;
            if (bytes.byteLength > MAX_COMMUNITY_VIDEO_BYTES) {
                throw UpstreamError.fromProvider(502, {
                    message: "Endpoint video is larger than 20 MB",
                });
            }
            return bytes;
        }
        if (
            "url" in video &&
            typeof video.url === "string" &&
            video.url.length > 0
        ) {
            return fetchCommunityVideoBytes(video.url, endpointBaseUrl);
        }
    }
    return null;
}

export function decodeCommunityBase64(value: string): Uint8Array | null {
    try {
        const encoded = value
            .replace(/^data:[^,]+,/, "")
            .replace(/\s/g, "")
            .replace(/-/g, "+")
            .replace(/_/g, "/");
        const decoded = atob(encoded);
        return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    } catch {
        return null;
    }
}

// Error bodies are diagnostic only. Read a small bounded prefix so an
// untrusted endpoint cannot force the Worker to buffer an arbitrary body.
async function readErrorBody(response: Response): Promise<string | undefined> {
    try {
        return await readResponseText(
            response,
            4096,
            () => new Error("error body exceeds 4 KiB"),
        );
    } catch {
        return undefined;
    } finally {
        await response.body?.cancel().catch(() => undefined);
    }
}

async function fetchCommunityImageBytes(
    value: string,
    endpointBaseUrl: string,
): Promise<Uint8Array> {
    const url = safeCommunityAssetUrl(value, endpointBaseUrl, "image");
    let response: Response;
    try {
        // The URL is validated against https + the private-host blocklist
        // above; following redirects would let the endpoint bounce us to an
        // unvalidated destination.
        response = await fetch(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
        });
    } catch (error) {
        throw UpstreamError.fromProvider(502, {
            message: "Endpoint image URL timed out or could not connect",
            responseBody: JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
            }),
            requestUrl: new URL(url),
        });
    }
    if (!response.ok) {
        throw new UpstreamError(502, {
            message: `Endpoint image URL responded ${response.status}`,
            upstreamStatus: response.status,
            responseBody: await readErrorBody(response),
            requestUrl: new URL(url),
        });
    }
    return readResponseBytes(response, MAX_COMMUNITY_IMAGE_BYTES, () =>
        UpstreamError.fromProvider(502, {
            message: "Endpoint image is larger than 20 MB",
        }),
    );
}

async function fetchCommunityVideoBytes(
    value: string,
    endpointBaseUrl: string,
): Promise<Uint8Array> {
    const url = safeCommunityAssetUrl(value, endpointBaseUrl, "video");
    let response: Response;
    try {
        response = await fetch(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
        });
    } catch (error) {
        throw UpstreamError.fromProvider(502, {
            message: "Endpoint video URL timed out or could not connect",
            responseBody: JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
            }),
            requestUrl: new URL(url),
        });
    }
    if (!response.ok) {
        throw new UpstreamError(502, {
            message: `Endpoint video URL responded ${response.status}`,
            upstreamStatus: response.status,
            responseBody: await readErrorBody(response),
            requestUrl: new URL(url),
        });
    }
    try {
        return await readResponseBytes(
            response,
            MAX_COMMUNITY_VIDEO_BYTES,
            () =>
                UpstreamError.fromProvider(502, {
                    message: "Endpoint video is larger than 20 MB",
                }),
        );
    } catch (error) {
        if (error instanceof UpstreamError) throw error;
        throw UpstreamError.fromProvider(502, {
            message: "Endpoint video could not be read",
            responseBody: JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
            }),
        });
    }
}

function safeCommunityAssetUrl(
    value: string,
    endpointBaseUrl: string,
    kind: "image" | "video",
): string {
    try {
        return normalizeCommunityAssetUrl(value, endpointBaseUrl);
    } catch {
        throw UpstreamError.fromProvider(502, {
            message: `Endpoint returned an unsafe ${kind} URL`,
        });
    }
}
