const sharp = require("sharp");

const MAX_BYTES = 5 * 1024 * 1024;
const FORMATS = new Set(["png", "jpeg", "webp"]);
const RULES = "PNG, JPEG, or WebP, at most 5 MB";

async function downloadScreenshot(url) {
    const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
        throw new Error(`Screenshot download returned HTTP ${response.status}`);
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
        await response.body?.cancel();
        throw new Error(`Screenshot exceeds 5 MB limit (${RULES})`);
    }
    if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > MAX_BYTES) {
            throw new Error(`Screenshot exceeds 5 MB limit (${RULES})`);
        }
        return buf;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_BYTES) {
                await reader.cancel();
                throw new Error(`Screenshot exceeds 5 MB limit (${RULES})`);
            }
            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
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
