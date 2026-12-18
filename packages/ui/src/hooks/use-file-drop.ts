import { type DragEvent, useCallback, useEffect, useMemo } from "react";
import { acquireDocumentFileDropGuard } from "../lib/document-file-drop-guard.ts";
import { partitionFiles, type RejectedFile } from "../lib/partition-files.ts";

export type FileDropOptions = {
    value: File[];
    onChange: (files: File[]) => void;
    onReject?: (rejected: RejectedFile[]) => void;
    maxFiles: number;
    maxSizeBytes: number;
    accept?: string;
    /** Ignore both drops and additions. */
    disabled?: boolean;
    /** Share one document-level guard so a near-miss drop cannot navigate away. */
    guardDocument?: boolean;
};

export type FileDrop = {
    /** Accepts files through the same rules as a drop and returns the rejects. */
    addFiles: (files: File[]) => RejectedFile[];
    /** False at the file limit: hide the add control then, drops still report. */
    canAdd: boolean;
    dropProps: {
        onDragOver: (event: DragEvent) => void;
        onDrop: (event: DragEvent) => void;
    };
};

/**
 * Handles files dropped on, or picked for, a controlled File[] field: applies
 * the size, count and type rules, calls back with the accepted set and the
 * rejects.
 */
export function useFileDrop({
    value,
    onChange,
    onReject,
    maxFiles,
    maxSizeBytes,
    accept,
    disabled = false,
    guardDocument = false,
}: FileDropOptions): FileDrop {
    useEffect(() => {
        if (!guardDocument) return;
        return acquireDocumentFileDropGuard(document);
    }, [guardDocument]);

    const addFiles = useCallback(
        (incoming: File[]) => {
            if (disabled || incoming.length === 0) return [];
            const { accepted, rejected } = partitionFiles(incoming, value, {
                maxFiles,
                maxSizeBytes,
                accept,
            });
            if (accepted.length > 0) onChange([...value, ...accepted]);
            if (rejected.length > 0) onReject?.(rejected);
            return rejected;
        },
        [disabled, value, onChange, onReject, maxFiles, maxSizeBytes, accept],
    );

    const dropProps = useMemo(
        () => ({
            onDragOver: (event: DragEvent) => event.preventDefault(),
            onDrop: (event: DragEvent) => {
                event.preventDefault();
                addFiles(Array.from(event.dataTransfer.files));
            },
        }),
        [addFiles],
    );

    return {
        addFiles,
        canAdd: !disabled && value.length < maxFiles,
        dropProps,
    };
}
