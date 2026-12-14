#!/usr/bin/env node

// Converts the submitted screenshot to the catalog format, uploads it to
// media.pollinations.ai, and prints the public URL.
const { downloadScreenshot, toCatalogWebp } = require("./screenshot.js");
const MAX_UPLOAD_RESPONSE_BYTES = 64 * 1024;

async function readBoundedText(response, maxBytes = MAX_UPLOAD_RESPONSE_BYTES) {
    const contentLength = Number(response.headers?.get("content-length") || 0);
    if (contentLength > maxBytes) {
        await response.body?.cancel?.();
        throw new Error(`Upload response exceeded ${maxBytes} bytes`);
    }
    const reader = response.body?.getReader?.();
    if (!reader) {
        const text = await response.text();
        if (Buffer.byteLength(text, "utf8") > maxBytes) {
            throw new Error(`Upload response exceeded ${maxBytes} bytes`);
        }
        return text;
    }
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new Error(`Upload response exceeded ${maxBytes} bytes`);
            }
            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
}

function validateUploadedUrl(value) {
    if (typeof value !== "string" || !value) {
        throw new Error("Screenshot upload response missing url");
    }
    const parsed = new URL(value);
    if (
        parsed.protocol !== "https:" ||
        parsed.hostname !== "media.pollinations.ai" ||
        parsed.username ||
        parsed.password
    ) {
        throw new Error(`Unexpected screenshot upload URL: ${value}`);
    }
    return parsed;
}

async function main() {
    const { SCREENSHOT_URL, POLLINATIONS_API_KEY } = process.env;
    if (!SCREENSHOT_URL || !POLLINATIONS_API_KEY)
        throw new Error("SCREENSHOT_URL and POLLINATIONS_API_KEY are required");

    const webp = await toCatalogWebp(await downloadScreenshot(SCREENSHOT_URL));
    const form = new FormData();
    form.append(
        "file",
        new Blob([webp], { type: "image/webp" }),
        "screenshot.webp",
    );
    const response = await fetch("https://media.pollinations.ai/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${POLLINATIONS_API_KEY}` },
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
    });
    const raw = await readBoundedText(response, 64 * 1024);
    if (!response.ok)
        throw new Error(
            `Screenshot upload returned HTTP ${response.status}: ${raw.slice(0, 500)}`,
        );
    const { url } = JSON.parse(raw);
    const parsedUrl = validateUploadedUrl(url);
    process.stdout.write(`${parsedUrl.href}\n`);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { readBoundedText, validateUploadedUrl };
