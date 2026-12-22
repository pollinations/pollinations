import { type DragEvent, useState } from "react";
import { partitionFiles, type RejectedFile } from "../lib/partition-files.ts";

export type UseFileFieldOptions = {
    value: File[];
    onChange: (files: File[]) => void;
    onReject?: (rejected: RejectedFile[]) => void;
    /** Comma-separated mime types, wildcards or extensions. */
    accept?: string;
    maxFiles: number;
    maxSizeBytes: number;
    /** Ignores added and dropped files. */
    disabled?: boolean;
};

export type UseFileFieldResult = {
    hasRoom: boolean;
    /** Files the last `add` turned down. */
    rejected: RejectedFile[];
    add: (files: File[]) => void;
    remove: (index: number) => void;
    /** Spread onto the drop target. */
    dropProps: {
        onDragOver: (event: DragEvent) => void;
        onDrop: (event: DragEvent) => void;
    };
};

/** A controlled list of files: limits, rejections, removal and drag and drop. */
export function useFileField({
    value,
    onChange,
    onReject,
    accept,
    maxFiles,
    maxSizeBytes,
    disabled = false,
}: UseFileFieldOptions): UseFileFieldResult {
    const [rejected, setRejected] = useState<RejectedFile[]>([]);

    function add(files: File[]) {
        if (disabled || !files.length) return;
        const result = partitionFiles(files, value, {
            accept,
            maxFiles,
            maxSizeBytes,
        });
        if (result.accepted.length) onChange([...value, ...result.accepted]);
        setRejected(result.rejected);
        if (result.rejected.length) onReject?.(result.rejected);
    }

    return {
        hasRoom: value.length < maxFiles,
        rejected,
        add,
        remove(index) {
            onChange(value.filter((_, n) => n !== index));
        },
        dropProps: {
            onDragOver(event) {
                event.preventDefault();
            },
            onDrop(event) {
                event.preventDefault();
                add(Array.from(event.dataTransfer.files));
            },
        },
    };
}
