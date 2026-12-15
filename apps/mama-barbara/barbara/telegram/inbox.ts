import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// Bound both disk usage and the cost of checking it. Never evict a user's files.
const MAX_FILES = 512;
const MAX_BYTES = 256 * 1024 * 1024;

export function saveInboxFile(dir: string, name: string, bytes: Uint8Array) {
    if (basename(name) !== name) throw new Error("Invalid attachment name");
    mkdirSync(dir, { recursive: true });
    const files = readdirSync(dir);
    if (files.length >= MAX_FILES) throw new Error("Telegram inbox is full");
    let size = bytes.byteLength;
    for (const file of files) size += statSync(join(dir, file)).size;
    if (size > MAX_BYTES) throw new Error("Telegram inbox is full");
    const path = join(dir, name);
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    return path;
}
