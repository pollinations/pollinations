import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// Bound both disk usage and the cost of checking it. Never evict a user's files.
const MAX_FILES = 512;
const MAX_BYTES = 256 * 1024 * 1024;

const INBOX_FULL =
    "My Telegram inbox is full. Please ask my owner to free up space, then resend the file.";

export async function receivePhoto(
    download: () => Promise<string | undefined>,
    reply: (message: string) => Promise<unknown>,
) {
    let message = "I couldn't download that photo. Please resend it.";
    try {
        const path = await download();
        if (path) return path;
    } catch (error) {
        if (error instanceof Error && error.message === INBOX_FULL)
            message = INBOX_FULL;
    }
    await reply(message);
}

export function saveInboxFile(dir: string, name: string, bytes: Uint8Array) {
    if (basename(name) !== name) throw new Error("Invalid attachment name");
    mkdirSync(dir, { recursive: true });
    const files = readdirSync(dir);
    if (files.length >= MAX_FILES) throw new Error(INBOX_FULL);
    let size = bytes.byteLength;
    for (const file of files) size += statSync(join(dir, file)).size;
    if (size > MAX_BYTES) throw new Error(INBOX_FULL);
    const path = join(dir, name);
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    return path;
}
