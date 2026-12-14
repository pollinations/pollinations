import { createHash } from "node:crypto";
import type { ImageInputErrorCode } from "@shared/error.ts";
import { UpstreamError } from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import {
    readResponseBytes,
    readResponsePrefix,
} from "@shared/response-bytes.ts";
import { validateUserMediaUrl } from "@shared/user-media-url.ts";
import { DATA_URI_PATTERN } from "@/image/params.ts";

/**
 * A user-supplied image we could not use.
 *
 * Always 400: the caller gave us a URL we cannot work with, so the failure is
 * theirs, not an upstream's. An image host's own status is kept in
 * `upstreamStatus` for observability only — surfacing it as ours would make a
 * dead link return 404 and a rate-limiting image CDN return 429.
 *
 * Carries the public status and original image-host diagnostics directly.
 */
export class UserImageError extends UpstreamError {
    override readonly name = "UserImageError";
    readonly errorCode: ImageInputErrorCode;

    constructor(
        message: string,
        errorCode: ImageInputErrorCode,
        requestUrl?: URL,
        upstreamStatus?: number,
    ) {
        super(400, { message, errorCode, requestUrl, upstreamStatus });
        this.errorCode = errorCode;
    }
}

/** Max bytes we will read for a single user-supplied image: 20MB. */
export const MAX_IMAGE_SIZE = 20 * 1024 * 1024;

/** Maps the shared user-media URL policy to the image API's error contract. */
function assertAllowedImageUrl(value: string): URL {
    const validation = validateUserMediaUrl(value);
    if (validation.ok) return validation.url;

    if (validation.reason === "invalid") {
        throw new UserImageError(
            `Invalid media URL ${value}: expected a valid HTTP(S) URL.`,
            "invalid_image_url",
        );
    }

    if (validation.reason === "protocol") {
        throw new UserImageError(
            `Invalid media URL ${value}: only HTTP(S) URLs can be fetched.`,
            "invalid_image_url",
        );
    }

    throw new UserImageError(
        `Invalid media URL ${value}: private or credentialed URLs are not allowed.`,
        "invalid_image_url",
    );
}

/** The image host's own status, phrased as something the caller can act on. */
function unreachableMessage(url: string, response: Response): string {
    const base = `Failed to fetch media from ${url}: HTTP ${response.status} ${response.statusText || "Unknown error"}`;
    switch (response.status) {
        case 401:
        case 403:
            return `${base}. The media requires authentication or is forbidden. Please use a publicly accessible URL.`;
        case 404:
            return `${base}. The media was not found. Please check the URL is correct.`;
        case 429:
            return `${base}. The media server is rate limiting requests. Please try a different source or wait before retrying.`;
        default:
            return base;
    }
}

function transportMessage(url: string, error: Error): string {
    const message = error.message || "Unknown error";
    if (error instanceof TypeError) {
        if (/dns|domain|not found|resolve/i.test(message)) {
            return `Invalid media URL ${url}: The domain could not be found. Please check the URL is correct.`;
        }
        if (/connect|refused|unreachable/i.test(message)) {
            return `Cannot connect to media server ${url}: Connection refused. The server may be down.`;
        }
    }
    return `Failed to fetch media from ${url}: ${message}`;
}

export type FetchUserImageOptions = {
    /** Bytes still available for this image. Defaults to the per-image cap. */
    maxBytes?: number;
    /**
     * `"manual"` refuses redirects outright. A redirect is followed to a host
     * the URL guard never saw, so the strict paths decline rather than
     * re-validate a moving target.
     */
    redirect?: RequestRedirect;
    signal?: AbortSignal;
    /** Read only this many leading bytes, e.g. to find an image's size. */
    prefixBytes?: number;
};

/**
 * The media type to forward upstream: whatever it says it is.
 *
 * This only labels the bytes for the provider, so it makes no judgement about
 * them. A declared type is relayed as-is even when it is not an image type —
 * whether the provider can use it is the provider's answer to give, and it
 * gives a better one than a guess from here would.
 *
 * The bytes are only consulted when nothing was declared, since something has
 * to be sent: `inlineData` and the `data:` URI format both require a type. If
 * that finds nothing either there is genuinely nothing to relay, and the
 * remaining option would be to invent one — which is what the old `image/jpeg`
 * default did.
 */
function resolveMimeType(
    bytes: Uint8Array,
    declared: string | null,
): string | null {
    const claimed = declared?.split(";")[0].trim().toLowerCase();
    return claimed || detectImageMimeType(bytes);
}

/**
 * Names a `data:` image by its content, as Media names a stored upload, so
 * both share a cache entry. Only what `fetchUserImage` would accept gets a
 * name: a cache hit skips decoding, so a malformed copy of an image must
 * never reach the image's result.
 */
export function inlineImageIdentity(imageUrl: string) {
    // The image parameters refuse what this pattern does not match.
    if (!imageUrl.startsWith("data:") || !DATA_URI_PATTERN.test(imageUrl))
        return;
    const comma = imageUrl.indexOf(",");
    const header = comma < 0 ? "" : imageUrl.slice(0, comma);
    if (comma < 0 || !/;base64$/i.test(header)) return;
    // What atob decodes: ASCII whitespace dropped, padding only at the end.
    const data = imageUrl.slice(comma + 1).replace(/[\t\n\f\r ]+/g, "");
    if (
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
        data.length % 4 === 1 ||
        (data.endsWith("=") && data.length % 4 !== 0)
    )
        return;
    const declared = header.slice(5).replace(/;base64$/i, "");
    const hash = createHash("sha256");
    let contentType: string | null = null;
    // Whole 4-character groups decode alone, so the image is never copied whole.
    for (let at = 0; at < data.length; at += 64 * 1024) {
        const bytes = Buffer.from(data.slice(at, at + 64 * 1024), "base64");
        contentType ??= resolveMimeType(bytes, declared);
        hash.update(bytes);
    }
    if (contentType) return { sha256: hash.digest("hex"), contentType };
}

/**
 * Decodes a `data:` image inlined in a JSON request. The bytes are already in
 * hand, so only the size cap and the media type apply.
 */
function decodeDataUri(
    imageUrl: string,
    maxBytes: number,
    prefixBytes?: number,
): Uint8Array {
    const comma = imageUrl.indexOf(",");
    const header = comma < 0 ? "" : imageUrl.slice(0, comma);
    if (comma < 0 || !/;base64$/i.test(header)) {
        throw new UserImageError(
            "Invalid media data URI: expected base64-encoded data.",
            "invalid_image_url",
        );
    }

    let binary: string;
    try {
        let data = imageUrl.slice(comma + 1);
        if (prefixBytes) {
            // Four base64 characters hold three bytes. Wrapped base64 has a
            // line break every 76 characters, so twice the length is enough.
            const length = Math.ceil(prefixBytes / 3) * 4;
            data = data
                .slice(0, length * 2)
                .replace(/\s/g, "")
                .slice(0, length);
        }
        binary = atob(data);
    } catch {
        throw new UserImageError(
            "Invalid media data URI: the base64 payload could not be decoded.",
            "invalid_image_url",
        );
    }

    if (binary.length > maxBytes) {
        throw new UserImageError(
            `Media too large: ${binary.length} bytes (max ${maxBytes} bytes remaining). Please use a smaller file.`,
            "image_too_large",
        );
    }

    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/**
 * Fetches one user-supplied image: guarded, size-capped, and labelled with a
 * media type to forward. Takes either a remote URL or a `data:` URI, so an
 * uploaded file and a linked one are held to the same limits.
 *
 * The type is only ever forwarded — it names the bytes for `inlineData`, a data
 * URI, or a multipart part — so this resolves one rather than judging whether
 * the image is usable. See `resolveMimeType`.
 */
export async function fetchUserImage(
    imageUrl: string,
    options: FetchUserImageOptions = {},
): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const {
        maxBytes = MAX_IMAGE_SIZE,
        redirect,
        signal,
        prefixBytes,
    } = options;

    if (imageUrl.startsWith("data:")) {
        const bytes = decodeDataUri(
            imageUrl,
            Math.min(MAX_IMAGE_SIZE, maxBytes),
            prefixBytes,
        );
        const mimeType = resolveMimeType(
            bytes,
            imageUrl.slice(5, imageUrl.indexOf(",")).replace(/;base64$/i, ""),
        );
        if (!mimeType) {
            throw new UserImageError(
                "Invalid media data URI: it declares no media type and its type could not be detected.",
                "unsupported_image_media_type",
            );
        }
        return { bytes, mimeType };
    }

    const url = assertAllowedImageUrl(imageUrl);
    // A stored upload's URL is private to its owner, but a failure is shared
    // with every request that joined the same generation.
    const storedInput = /^\/i_[0-9a-f]{64}$/.test(url.pathname);
    const shownUrl = storedInput ? "an uploaded image" : imageUrl;

    let response: Response;
    try {
        response = await fetch(url, {
            ...(redirect && { redirect }),
            headers: { "User-Agent": "Pollinations/1.0" },
            ...(signal && { signal }),
        });
    } catch (thrown) {
        const error =
            thrown instanceof Error ? thrown : new Error(String(thrown));
        // Our storage failing is not the caller's error: keep it retryable.
        if (storedInput && !signal?.aborted)
            throw new UpstreamError(502, {
                message: "An uploaded image is temporarily unavailable",
            });
        throw new UserImageError(
            transportMessage(shownUrl, error),
            "failed_to_download_image",
            url,
        );
    }

    if (
        redirect === "manual" &&
        response.status >= 300 &&
        response.status < 400
    ) {
        throw new UserImageError(
            `Media URL ${shownUrl} redirects. Please provide a direct public URL.`,
            "invalid_image_url",
            url,
            response.status,
        );
    }

    if (!response.ok) {
        // Our storage failing is not the caller's error: keep it retryable.
        if (storedInput && response.status >= 500)
            throw new UpstreamError(502, {
                message: "An uploaded image is temporarily unavailable",
                upstreamStatus: response.status,
            });
        throw new UserImageError(
            unreachableMessage(shownUrl, response),
            "failed_to_download_image",
            url,
            response.status,
        );
    }

    const cap = Math.min(MAX_IMAGE_SIZE, maxBytes);
    if (cap <= 0) {
        throw new UserImageError(
            `Too many media bytes in request (max ${MAX_IMAGE_SIZE} bytes).`,
            "image_too_large",
        );
    }

    let bytes: Uint8Array;
    try {
        bytes = prefixBytes
            ? await readResponsePrefix(response, prefixBytes)
            : await readResponseBytes(
                  response,
                  cap,
                  (total) =>
                      new UserImageError(
                          `Media too large: ${total} bytes (max ${cap} bytes remaining). Please use a smaller file.`,
                          "image_too_large",
                      ),
              );
    } catch (thrown) {
        if (thrown instanceof UserImageError) throw thrown;
        const error =
            thrown instanceof Error ? thrown : new Error(String(thrown));
        // Our storage failing is not the caller's error: keep it retryable.
        if (storedInput && !signal?.aborted)
            throw new UpstreamError(502, {
                message: "An uploaded image is temporarily unavailable",
            });
        // The body never arrived. The media type is still unknown at this
        // point, so blaming it would send callers looking at an image we never
        // actually read.
        throw new UserImageError(
            `Failed to read media ${shownUrl}: ${error.message}`,
            "failed_to_download_image",
            url,
        );
    }

    const mimeType = resolveMimeType(
        bytes,
        response.headers.get("content-type"),
    );
    if (!mimeType) {
        throw new UserImageError(
            `Unsupported media format from ${shownUrl}: the response carries no content-type and its type could not be detected.`,
            "unsupported_image_media_type",
            url,
        );
    }

    return { bytes, mimeType };
}
