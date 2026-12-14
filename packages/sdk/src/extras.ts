import type {
    AudioBinaryResponse,
    ChatResponse,
    ImageResponse,
    VideoResponse,
} from "./types.js";

export interface ImageResponseExt extends ImageResponse {
    /** Save image to file (Node.js only) */
    saveToFile: (path: string) => Promise<void>;
    /** Get as base64 string */
    toBase64: () => string;
    /** Get as data URL (ready for img src) */
    toDataURL: () => string;
}

/** Extended video response with helper methods */
export interface VideoResponseExt extends VideoResponse {
    /** Save video to file (Node.js only) */
    saveToFile: (path: string) => Promise<void>;
    /** Get as base64 string */
    toBase64: () => string;
    /** Get as data URL */
    toDataURL: () => string;
}

/** Extended audio response with helper methods */
export interface AudioResponseExt extends AudioBinaryResponse {
    /** Save audio to file (Node.js only) */
    saveToFile: (path: string) => Promise<void>;
    /** Get as base64 string */
    toBase64: () => string;
    /** Get as data URL (ready for audio src) */
    toDataURL: () => string;
}

/** Extended chat response with extra metadata */
export interface ChatResponseExt extends ChatResponse {
    /** The actual text content (shortcut) */
    text: string;
    /** Token usage stats */
    tokens: {
        input: number;
        output: number;
        total: number;
        cached?: number;
        reasoning?: number;
    };
    /** The actual model that was used */
    actualModel: string;
    /** Request ID for tracking */
    requestId: string;
}

// ============================================================================
// Helper Functions
// ============================================================================

/** Convert ArrayBuffer to base64 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
    try {
        const g = globalThis as Record<string, unknown>;
        if (typeof g.Buffer === "function") {
            const NodeBuffer = g.Buffer as typeof Buffer;
            return NodeBuffer.from(buffer).toString("base64");
        }
    } catch {
        // Fall through to browser implementation
    }
    // Browser
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

/** Check if running in Node.js environment */
function isNodeEnvironment(): boolean {
    try {
        const g = globalThis as Record<string, unknown>;
        if (g.process && typeof g.process === "object") {
            const proc = g.process as { versions?: { node?: string } };
            return typeof proc.versions?.node === "string";
        }
    } catch {
        return false;
    }
    return false;
}

/** Build a unique staging path in the same directory as `targetPath`. */
function stagingFilePath(targetPath: string): string {
    const sep = Math.max(
        targetPath.lastIndexOf("/"),
        targetPath.lastIndexOf("\\"),
    );
    const dir = sep >= 0 ? targetPath.slice(0, sep + 1) : "";
    const base = sep >= 0 ? targetPath.slice(sep + 1) : targetPath;
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    return `${dir}.${base}.${suffix}.tmp`;
}

/** Rename `from` to `to`, retrying transient Windows locking errors during concurrent saves. */
async function renameWithRetry(
    fs: typeof import("fs").promises,
    from: string,
    to: string,
): Promise<void> {
    const isWindows = process.platform === "win32";
    const maxAttempts = isWindows ? 6 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            await fs.rename(from, to);
            return;
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            const retryable =
                isWindows &&
                (code === "EPERM" || code === "EACCES" || code === "EBUSY");
            if (!retryable || attempt === maxAttempts - 1) {
                throw err;
            }
            await new Promise((resolve) =>
                setTimeout(resolve, 10 * 2 ** attempt),
            );
        }
    }
}

/** Save buffer to file (Node.js only) */
async function saveBufferToFile(
    buffer: ArrayBuffer,
    filePath: string,
): Promise<void> {
    if (!isNodeEnvironment()) {
        throw new Error(
            "saveToFile() is only available in Node.js. In browsers, use toDataURL() or toBase64() instead.",
        );
    }

    // Dynamic import for Node.js fs - wrapped to avoid bundler issues
    const fsModule = "fs";
    const { promises: fs, constants: fsConstants } = (await import(
        /* @vite-ignore */ fsModule
    )) as typeof import("fs");
    const g = globalThis as Record<string, unknown>;
    const NodeBuffer = g.Buffer as typeof Buffer;
    const data = NodeBuffer.from(buffer);

    let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try {
        stat = await fs.lstat(filePath);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
        }
    }

    let targetPath = filePath;
    let targetStat = stat;
    if (stat?.isSymbolicLink()) {
        try {
            targetPath = await fs.realpath(filePath);
            targetStat = await fs.lstat(targetPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
            }
            // Dangling symlink: fall back to direct write so the link target is created as before.
            await fs.writeFile(filePath, data);
            return;
        }
    }

    if (targetStat) {
        if (!targetStat.isFile()) {
            await fs.writeFile(targetPath, data);
            return;
        }
        await fs.access(targetPath, fsConstants.W_OK);
        // Preserve hardlinks instead of unlinking the shared inode via rename.
        if (targetStat.nlink > 1) {
            await fs.writeFile(targetPath, data);
            return;
        }
    }

    const tmpPath = stagingFilePath(targetPath);
    const mode = targetStat ? targetStat.mode & 0o777 : undefined;
    try {
        await fs.writeFile(tmpPath, data, {
            flag: "wx",
            ...(mode !== undefined ? { mode } : {}),
        });
        if (mode !== undefined) {
            await fs.chmod(tmpPath, mode);
        }
        await renameWithRetry(fs, tmpPath, targetPath);
    } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
    }
}

/** Wrap image response with helper methods */
export function wrapImageResponse(response: ImageResponse): ImageResponseExt {
    return {
        ...response,
        saveToFile: (path: string) => saveBufferToFile(response.buffer, path),
        toBase64: () => arrayBufferToBase64(response.buffer),
        toDataURL: () =>
            `data:${response.contentType};base64,${arrayBufferToBase64(response.buffer)}`,
    };
}

/** Wrap video response with helper methods */
export function wrapVideoResponse(response: VideoResponse): VideoResponseExt {
    return {
        ...response,
        saveToFile: (path: string) => saveBufferToFile(response.buffer, path),
        toBase64: () => arrayBufferToBase64(response.buffer),
        toDataURL: () =>
            `data:${response.contentType};base64,${arrayBufferToBase64(response.buffer)}`,
    };
}

/** Wrap audio response with helper methods */
export function wrapAudioResponse(
    response: AudioBinaryResponse,
): AudioResponseExt {
    return {
        ...response,
        saveToFile: (path: string) => saveBufferToFile(response.buffer, path),
        toBase64: () => arrayBufferToBase64(response.buffer),
        toDataURL: () =>
            `data:${response.contentType};base64,${arrayBufferToBase64(response.buffer)}`,
    };
}

/** Wrap chat response with extra metadata */
export function wrapChatResponse(response: ChatResponse): ChatResponseExt {
    const usage = response.usage;
    return {
        ...response,
        text:
            response.choices[0]?.message?.content ||
            response.choices[0]?.message?.refusal ||
            "",
        tokens: {
            input: usage?.prompt_tokens || 0,
            output: usage?.completion_tokens || 0,
            total: usage?.total_tokens || 0,
            cached: usage?.prompt_tokens_details?.cached_tokens,
            reasoning: usage?.completion_tokens_details?.reasoning_tokens,
        },
        actualModel: response.model,
        requestId: response.id,
    };
}
