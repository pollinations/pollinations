import type { ReactNode } from "react";
import { useFileUpload } from "../hooks/use-file-upload.ts";
import { cn } from "../lib/cn.ts";
import {
    mediaActionTileClass,
    mediaTileTint,
    type TileModality,
} from "../lib/media-action-tile.ts";
import type { RejectedFile } from "../lib/partition-files.ts";
import { ImageIcon, MediaFileIcon } from "../primitives/icons/index.tsx";
import { UploadedFileTile } from "./UploadedMedia.tsx";

export type FileUploadProps = {
    value: File[];
    onChange: (files: File[]) => void;
    onReject?: (rejected: RejectedFile[]) => void;
    maxFiles?: number;
    maxSizeBytes?: number;
    accept?: string;
    icon?: ReactNode;
    label?: ReactNode;
    inputLabel?: string;
    previewIcon?: ReactNode;
    tileModality?: TileModality;
    /** Fully locks the field: no add, no remove, drops ignored. */
    disabled?: boolean;
    className?: string;
    /** Render the add control when the caller owns the preview queue. */
    actionsOnly?: boolean;
};

export function FileUpload({
    value,
    onChange,
    onReject,
    maxFiles = 4,
    maxSizeBytes = 10 * 1024 * 1024,
    accept = "image/*",
    tileModality,
    icon,
    inputLabel,
    label = (
        <>
            Drag here or <span className="polli:underline">browse</span>
        </>
    ),
    previewIcon,
    disabled = false,
    className,
    actionsOnly = false,
}: FileUploadProps) {
    // Only `disabled` blocks drop handling. At the file limit the browse/add
    // controls disappear, but over-limit drops still flow through partitionFiles
    // and are reported as `{ reason: "count" }` via onReject.
    const upload = useFileUpload({
        value,
        onChange,
        onReject,
        maxFiles,
        maxSizeBytes,
        accept,
        disabled,
    });
    const canAdd = !disabled && upload.hasRoom;

    if (actionsOnly && !canAdd && value.length) return null;
    return (
        <fieldset
            disabled={disabled}
            className={cn(
                "polli:m-0 polli:min-w-0 polli:border-0 polli:p-0",
                disabled && "polli:opacity-50",
                className,
            )}
            {...upload.dropProps}
        >
            <ul className="polli:m-0 polli:flex polli:flex-wrap polli:gap-3 polli:p-0">
                {!actionsOnly &&
                    value.map((file, index) => (
                        <li
                            key={`${file.name}-${index}`}
                            className="polli:list-none"
                        >
                            <UploadedFileTile
                                file={file}
                                modality={tileModality}
                                previewIcon={previewIcon}
                                disabled={disabled}
                                onRemove={() => upload.removeFile(index)}
                            />
                        </li>
                    ))}
                {(canAdd || value.length === 0) && (
                    <li className="polli:list-none">
                        <label
                            htmlFor={upload.inputId}
                            className={mediaActionTileClass(!canAdd)}
                            {...mediaTileTint(tileModality)}
                        >
                            {icon ??
                                (tileModality ? (
                                    <MediaFileIcon modality={tileModality} />
                                ) : (
                                    <ImageIcon />
                                ))}
                            <span>{label}</span>
                            <input
                                id={upload.inputId}
                                ref={upload.inputRef}
                                aria-label={inputLabel}
                                type="file"
                                accept={accept}
                                multiple={maxFiles > 1}
                                disabled={!canAdd}
                                className="polli:sr-only"
                                onChange={upload.onInputChange}
                            />
                        </label>
                    </li>
                )}
            </ul>
        </fieldset>
    );
}
