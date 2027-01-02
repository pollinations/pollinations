import { UpstreamError } from "@shared/error.ts";

/** Releases an opened download and fails the attempt with a retryable 502. */
export function rejectVideoDownload(
    response: Response,
    message: string,
): never {
    void response.body?.cancel().catch(() => undefined);
    throw UpstreamError.fromProvider(502, { message });
}

/** A provider's video download as a stream; adapters that know the type override `mimeType`. */
export function videoBody(response: Response, provider = "Video") {
    const header = response.headers.get("content-length");
    const length =
        header !== null && !response.headers.has("content-encoding")
            ? Number(header)
            : undefined;
    if (
        !response.body ||
        (length !== undefined && (!Number.isSafeInteger(length) || length <= 0))
    ) {
        rejectVideoDownload(
            response,
            `${provider} provider returned an empty response or invalid content length`,
        );
    }
    return { stream: response.body, length, mimeType: "video/mp4" };
}
