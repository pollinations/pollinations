import debug from "debug";
import { dump, type IExif, insert, TagValues } from "piexif-ts";

const logPerf = debug("pollinations:perf");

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
                [TagValues.ExifIFD.UserComment]: JSON.stringify({
                    ...safeParams,
                    ...resultMetadata,
                }),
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
