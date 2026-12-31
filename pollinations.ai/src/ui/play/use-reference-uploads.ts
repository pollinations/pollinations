import type { Pollinations } from "@pollinations/sdk";
import { type UseFileFieldOptions, useFileField } from "@pollinations/ui/hooks";
import { useMemo } from "react";
import { type ReferenceUploads, uploadReference } from "./playground-audio";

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

/** Share the picker limits and rejection messages. Only handle image pastes. */
export function useReferenceImagePaste(options: UseFileFieldOptions) {
    const { add } = useFileField(options);
    return (files: ArrayLike<File>) => {
        if (options.disabled) return false;
        const images = Array.from(files).filter((file) =>
            file.type.startsWith("image/"),
        );
        if (!images.length) return false;
        add(images);
        return true;
    };
}
