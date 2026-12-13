import debug from "debug";
import { dump, type IExif, insert, TagValues } from "piexif-ts";

const logPerf = debug("pollinations:perf");

/**
 * Cap on the JSON payload embedded in the output image's EXIF UserComment.
 * The comment rides along on every copy of the image, including the
 * publicly-readable media-cache object, so it must not become an arbitrary
 * high-volume content channel: request prompts are allowed up to 32k
 * characters, and every one of them would otherwise be hosted verbatim (and
 * kept alive indefinitely by the TTL refresh on read). Provenance only needs
 * a preview of the prompt plus the bounded generation parameters.
 */
const MAX_EXIF_USER_COMMENT_CHARS = 4_096;

/** Prompt fields are truncated to this length before the final backstop cap. */
const MAX_EXIF_PROMPT_CHARS = 1_000;

function buildUserComment(
    safeParams: object,
    resultMetadata: object,
): string {
    const params = safeParams as Record<string, unknown>;
    const truncate = (value: unknown): unknown =>
        typeof value === "string" && value.length > MAX_EXIF_PROMPT_CHARS
            ? `${value.slice(0, MAX_EXIF_PROMPT_CHARS)}…`
            : value;
    const comment = JSON.stringify({
        ...params,
        prompt: truncate(params.prompt),
        originalPrompt: truncate(params.originalPrompt),
        ...resultMetadata,
    });
    if (comment.length <= MAX_EXIF_USER_COMMENT_CHARS) return comment;
    // Backstop for pathological parameter sets: cut the serialization and
    // mark it, rather than exceeding the embedded-payload budget.
    return `${comment.slice(0, MAX_EXIF_USER_COMMENT_CHARS - 1)}…`;
}

export async function writeExifMetadata(
    buffer: Buffer,
    safeParams: object,
    resultMetadata: object,
): Promise<Buffer> {
    // piexif only inserts metadata into JPEGs.
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return buffer;

    const startTime = Date.now();
    try {
        const params = safeParams as Record<string, unknown>;
        const model = typeof params.model === "string" ? params.model : "";

        const exifObj: IExif = {
            "0th": {
                [TagValues.ImageIFD.Make]: model,
            },
            Exif: {
                [TagValues.ExifIFD.UserComment]: buildUserComment(
                    safeParams,
                    resultMetadata,
                ),
            },
        };

        const exifBytes = dump(exifObj);
        // latin1 maps bytes 1:1 without building a string node per byte.
        const newBinaryString = insert(exifBytes, buffer.toString("latin1"));
        const newBuffer = Buffer.from(newBinaryString, "latin1");

        logPerf(`EXIF writing duration: ${Date.now() - startTime}ms`);
        return newBuffer;
    } catch (err) {
        logPerf(`EXIF writing skipped (${Date.now() - startTime}ms): ${err}`);
        return buffer;
    }
}
