const sharp = require("sharp");
const { readResponseBytes } = require("../../../shared/response-bytes.ts");

const MAX_BYTES = 5 * 1024 * 1024;
const FORMATS = new Set(["png", "jpeg", "webp"]);
const RULES = "PNG, JPEG, or WebP, at most 5 MB";

async function downloadScreenshot(url, waits = [5_000, 30_000]) {
    try {
        const response = await fetch(url, {
            redirect: "follow",
            signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok)
            throw new Error(
                `Screenshot download returned HTTP ${response.status}`,
            );
        const bytes = await readResponseBytes(
            response,
            MAX_BYTES,
            () =>
                new RangeError(`Screenshot is too large; it must be ${RULES}.`),
        );
        return Buffer.from(bytes.buffer);
    } catch (error) {
        console.error(
            "Screenshot download failed:",
            error.message,
            error.cause?.code ?? "",
        );
        if (error instanceof RangeError || !waits.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, waits[0]));
        return downloadScreenshot(url, waits.slice(1));
    }
}

async function screenshotErrors(buffer) {
    if (buffer.length > MAX_BYTES)
        return [
            `Screenshot is ${(buffer.length / 1024 / 1024).toFixed(1)} MB; it must be ${RULES}.`,
        ];
    let metadata;
    try {
        metadata = await sharp(buffer).metadata();
    } catch {
        return [`Screenshot is not a readable image; it must be ${RULES}.`];
    }
    const { format } = metadata;
    if (!FORMATS.has(format))
        return [`Screenshot is ${format}; it must be ${RULES}.`];
    return [];
}

function toCatalogWebp(buffer) {
    return sharp(buffer)
        .resize(1280, 720, { fit: "cover", position: "top" })
        .webp({ quality: 80 })
        .toBuffer();
}

module.exports = { downloadScreenshot, screenshotErrors, toCatalogWebp };
