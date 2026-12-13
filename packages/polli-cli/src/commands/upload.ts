import { createReadStream, openAsBlob, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { MEDIA_URL } from "../lib/config.js";
import { requireFile } from "../lib/input-file.js";
import { mimeTypeFor } from "../lib/mime.js";
import { fail, getOutputMode, printMeta } from "../lib/output.js";

/** Percent-encode a value for an RFC 8187 `filename*` parameter. */
const encodeExtValue = (value: string) =>
    encodeURIComponent(value).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );

/** Characters a header value can carry as-is (printable Latin-1). */
const HEADER_SAFE = /^[\x20-\x7e\xa0-\xff]*$/;

/**
 * Headers that carry the original filename. Header values must be byte
 * strings, so a raw `X-File-Name` with CJK or emoji makes fetch throw before
 * anything is sent. The UTF-8 name always travels in `Content-Disposition`
 * (RFC 8187 `filename*`). `X-File-Name` is still sent when the name fits in
 * a header, so older media servers keep the name too.
 */
export const fileNameHeaders = (name: string): Record<string, string> => ({
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeExtValue(name)}`,
    ...(HEADER_SAFE.test(name) && { "X-File-Name": name }),
});

interface UploadResponse {
    id: string;
    url: string;
    contentType: string;
    size: number;
}

export const uploadCommand = new Command("upload")
    .description(
        "Upload a local file to media.pollinations.ai and print its public URL",
    )
    .argument("<file>", "Path to the local file to upload")
    .action(async (file: string) => {
        const key = requireKey();
        const isHuman = getOutputMode() === "human";

        const size = requireFile(file);
        const mime = mimeTypeFor(file);
        // media.pollinations.ai reads a raw application/json body as its
        // base64 upload request, not as a file. Send JSON files as a
        // multipart part so the bytes are stored and keep their type.
        const asMultipart = mime === "application/json";
        let uploadRequest: RequestInit & { duplex?: "half" };
        if (asMultipart) {
            // A file-backed Blob streams from disk; pipes have no size to
            // back one, so read those.
            const content = statSync(file).isFile()
                ? await openAsBlob(file, { type: mime })
                : new Blob([new Uint8Array(await readFile(file))], {
                      type: mime,
                  });
            const form = new FormData();
            form.append("file", content, basename(file));
            uploadRequest = {
                method: "POST",
                headers: { Authorization: `Bearer ${key}` },
                body: form,
            };
        } else {
            const body = statSync(file).isFile()
                ? createReadStream(file)
                : await readFile(file);
            uploadRequest = {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": mime,
                    "Content-Length": String(
                        Buffer.isBuffer(body) ? body.byteLength : size,
                    ),
                    ...fileNameHeaders(basename(file)),
                },
                body: body as unknown as BodyInit,
                duplex: "half",
            };
        }
        const res = await fetch(`${MEDIA_URL}/upload`, uploadRequest);

        if (!res.ok) {
            const text = await res.text().catch(() => "");
            fail(`${res.status} ${res.statusText}: ${text}`);
        }

        const data = (await res.json()) as UploadResponse;

        if (isHuman) {
            process.stdout.write(`${data.url}\n`);
            printMeta({
                id: data.id,
                contentType: data.contentType,
                size: data.size,
            });
        } else {
            process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        }
    });
