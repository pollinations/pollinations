import { type DragEvent, useState } from "react";
import {
    type PartitionOptions,
    partitionFiles,
    type RejectedFile,
    type RejectReason,
} from "../lib/partition-files.ts";

export type UseFileDropOptions = PartitionOptions & {
    value: File[];
    onChange: (files: File[]) => void;
    onReject?: (rejected: RejectedFile[]) => void;
    /**
     * Messages shown through `error` for the first rejection when the caller
     * has no `onReject` handler of its own.
     */
    rejectMessages?: Record<RejectReason, string>;
    /** Fully locks adding: drops and `addFiles` are ignored. */
    disabled?: boolean;
    /** Ignore drops only (e.g. while recording); `addFiles` still works. */
    dropDisabled?: boolean;
};

export type UseFileDropResult = {
    /** Room for at least one more file under `maxFiles`. */
    hasRoom: boolean;
    /** First rejection message, when `rejectMessages` applies; "" otherwise. */
    error: string;
    /** Partition incoming files and append the accepted ones. */
    addFiles: (files: File[]) => void;
    removeFile: (index: number) => void;
    /** Spread onto the drop target element. */
    dropProps: {
        onDragOver: (event: DragEvent) => void;
        onDrop: (event: DragEvent) => void;
    };
};

/**
 * File intake shared by upload controls: type/size/count partitioning,
 * rejection reporting and drag-and-drop handlers.
 */
export function useFileDrop({
    value,
    onChange,
    onReject,
    rejectMessages,
    disabled = false,
    dropDisabled = false,
    accept,
    maxFiles,
    maxSizeBytes,
}: UseFileDropOptions): UseFileDropResult {
    const [error, setError] = useState("");

    function addFiles(incoming: File[]) {
        if (disabled || incoming.length === 0) return;
        const { accepted, rejected } = partitionFiles(incoming, value, {
            accept,
            maxFiles,
            maxSizeBytes,
        });
        if (accepted.length > 0) onChange([...value, ...accepted]);
        setError("");
        if (rejected.length > 0) {
            if (onReject) onReject(rejected);
            else if (rejectMessages)
                setError(rejectMessages[rejected[0].reason]);
        }
    }

    return {
        hasRoom: value.length < maxFiles,
        error,
        addFiles,
        removeFile: (index) => onChange(value.filter((_, n) => n !== index)),
        dropProps: {
            onDragOver: (event) => event.preventDefault(),
            onDrop: (event) => {
                event.preventDefault();
                if (!dropDisabled)
                    addFiles(Array.from(event.dataTransfer.files));
            },
        },
    };
}
