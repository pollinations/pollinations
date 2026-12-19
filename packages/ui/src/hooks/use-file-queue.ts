import type { PartitionOptions, RejectedFile } from "../lib/partition-files.ts";
import { partitionFiles } from "../lib/partition-files.ts";

export type UseFileQueueOptions = PartitionOptions & {
    /** The current selection. */
    value: File[];
    /** Receives the selection plus the accepted files. */
    onChange: (files: File[]) => void;
    /** Receives the files that failed type, size or count checks. */
    onReject?: (files: RejectedFile[]) => void;
    /** Ignores incoming files entirely. */
    disabled?: boolean;
};

export type UseFileQueueValue = {
    /** False at the file limit: no slot for another file. */
    canAdd: boolean;
    /**
     * Partition `files` against the current selection, append the accepted
     * ones through `onChange` and report the rejected ones via `onReject`.
     * A no-op while `disabled`.
     */
    add: (files: File[]) => void;
};

/**
 * Shared add logic for file inputs: type/size/count checks against the current
 * selection, then append or reject. Used by FileUpload and AudioInput, which
 * differ only in how they surface rejections and gate the add control.
 */
export function useFileQueue({
    value,
    onChange,
    onReject,
    disabled = false,
    ...limits
}: UseFileQueueOptions): UseFileQueueValue {
    const canAdd = value.length < limits.maxFiles;

    function add(incoming: File[]) {
        if (disabled || incoming.length === 0) return;
        const { accepted, rejected } = partitionFiles(incoming, value, limits);
        if (accepted.length > 0) onChange([...value, ...accepted]);
        if (rejected.length > 0) onReject?.(rejected);
    }

    return { canAdd, add };
}
