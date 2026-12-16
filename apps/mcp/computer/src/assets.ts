import type { AssetsClient, WorkspaceLike } from "@cloudflare/computer/assets";

export const ASSET_PUBLISH_WINDOW_MS = 60_000;
export const ASSET_PUBLISH_MAX_PER_WINDOW = 10;

// The media service's MediaUpload RPC entrypoint, narrowed to what this
// Worker calls. Declared here rather than imported: pulling the media
// source into this program makes tsc recurse through the shared R2 types.
export type MediaService = {
    upload(
        body: ReadableStream<Uint8Array>,
        input: {
            id?: string;
            contentType: string;
            fileName?: string;
            size: number;
            userId?: string;
            uploadedBy?: string;
        },
    ): Promise<{ id: string; url: string; contentType: string; size: number }>;
    get(id: string): Promise<Response | null>;
};

async function scopedContentId(
    userId: string | undefined,
    bytes: Uint8Array,
): Promise<string> {
    const prefix = new TextEncoder().encode(`${userId ?? ""}:`);
    const combined = new Uint8Array(prefix.length + bytes.byteLength);
    combined.set(prefix, 0);
    combined.set(bytes, prefix.length);
    const digest = await crypto.subtle.digest("SHA-256", combined);
    return Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
    ).join("");
}

// Backs the in-shell `assets publish <path>` command with the Pollinations
// media service: the file is copied to media storage and its public URL is
// printed. Uploads are attributed to the workspace owner, deduplicated per
// owner by content hash, and rate-limited per workspace.
export function createMediaAssets(
    workspace: WorkspaceLike,
    media: MediaService,
    getUserId?: () => string | undefined,
    options?: {
        maxPerWindow?: number;
        windowMs?: number;
        now?: () => number;
    },
): AssetsClient {
    const maxPerWindow = options?.maxPerWindow ?? ASSET_PUBLISH_MAX_PER_WINDOW;
    const windowMs = options?.windowMs ?? ASSET_PUBLISH_WINDOW_MS;
    const now = options?.now ?? (() => Date.now());
    const publishTimestamps: number[] = [];

    return {
        async share(path) {
            const current = now();
            const cutoff = current - windowMs;
            while (
                publishTimestamps.length > 0 &&
                publishTimestamps[0] <= cutoff
            ) {
                publishTimestamps.shift();
            }
            if (publishTimestamps.length >= maxPerWindow) {
                throw new Error(
                    "Too many asset publishes. Please slow down and try again shortly.",
                );
            }
            publishTimestamps.push(current);

            const { size } = await workspace.fs.stat(path);
            const stream = await workspace.fs.readFile(path);
            const bytes = new Uint8Array(
                await new Response(stream).arrayBuffer(),
            );
            const userId = getUserId?.();
            const id = await scopedContentId(userId, bytes);
            const upload = await media.upload(new Blob([bytes]).stream(), {
                id,
                contentType: contentTypeFor(path),
                fileName: path.slice(path.lastIndexOf("/") + 1),
                size,
                ...(userId && { userId, uploadedBy: userId }),
            });
            return upload.url;
        },
    };
}

const CONTENT_TYPES: Record<string, string> = {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    json: "application/json",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    mp4: "video/mp4",
    zip: "application/zip",
};

function contentTypeFor(path: string): string {
    const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    return CONTENT_TYPES[extension] ?? "application/octet-stream";
}
