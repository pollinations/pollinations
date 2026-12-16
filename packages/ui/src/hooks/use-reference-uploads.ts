import type { Pollinations } from "@pollinations/sdk";
import { useMemo } from "react";

/** Uploads already made or in flight, per file, until the media expires. */
export type ReferenceUploads = WeakMap<
    File,
    { url: Promise<string>; expires: number }
>;

const MEDIA_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Uploads a file once and returns its link. The pending upload is cached too,
 * so concurrent requests share it; a failed one can be retried.
 */
export function uploadReference(
    client: Pollinations,
    file: File,
    uploads?: ReferenceUploads,
): Promise<string> {
    const previous = uploads?.get(file);
    if (previous && previous.expires > Date.now()) return previous.url;
    const url = client.upload(file, { name: file.name }).then(
        (result) => result.url,
        (error: unknown) => {
            uploads?.delete(file);
            throw error;
        },
    );
    uploads?.set(file, { url, expires: Date.now() + MEDIA_LIFETIME_MS });
    return url;
}

/**
 * One upload cache per client: links belong to the key that made them.
 * `client` is null while signed out, and `upload` then rejects.
 */
export function useReferenceUploads(client: Pollinations | null) {
    const uploads = useMemo(() => new WeakMap() as ReferenceUploads, [client]);
    async function upload(file: File) {
        if (!client) throw new Error("Connect to upload files.");
        return uploadReference(client, file, uploads);
    }
    return { uploads, upload };
}

export type UseReferenceUploadsResult = ReturnType<typeof useReferenceUploads>;
