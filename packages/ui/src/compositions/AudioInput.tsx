import { useCallback, useState } from "react";
import { useFileUpload } from "../hooks/use-file-upload.ts";
import {
    mediaActionTileClass,
    mediaTileTint,
    type TileModality,
} from "../lib/media-action-tile.ts";
import type { RejectedFile } from "../lib/partition-files.ts";
import { MediaFileIcon } from "../primitives/icons/index.tsx";
import { Text } from "../primitives/Typography.tsx";
import { AudioRecorder } from "./AudioRecorder.tsx";
import { UploadedFileTile } from "./UploadedMedia.tsx";

export type AudioInputProps = {
    value: File[];
    onChange: (files: File[]) => void;
    onBusyChange?: (busy: boolean) => void;
    /** Browser-readable duration in seconds, or null when local preview is unavailable. */
    onClipDuration?: (file: File, seconds: number | null) => void;
    onReject?: (files: RejectedFile[]) => void;
    accept?: string;
    importLabel?: string;
    inputLabel?: string;
    tileModality?: TileModality;
    maxFiles?: number;
    maxSizeBytes: number;
    disabled?: boolean;
    /** Render the recording and import actions inline with a shared preview queue. */
    actionsOnly?: boolean;
};

export function AudioInput({
    value,
    onChange,
    onBusyChange,
    onClipDuration,
    onReject,
    accept = "audio/*",
    importLabel,
    inputLabel = importLabel ?? "Choose audio file",
    tileModality = "audio",
    maxFiles = 1,
    maxSizeBytes,
    disabled = false,
    actionsOnly = false,
}: AudioInputProps) {
    const [busy, setBusy] = useState(false);
    const changeBusy = useCallback(
        (active: boolean) => {
            setBusy(active);
            onBusyChange?.(active);
        },
        [onBusyChange],
    );
    const upload = useFileUpload({
        value,
        onChange,
        onReject,
        rejectMessages: {
            size: "File exceeds the size limit.",
            count: "Too many clips.",
            type: "Choose a supported file type.",
        },
        accept,
        maxFiles,
        maxSizeBytes,
        disabled,
        dropDisabled: busy,
    });
    const canAdd = upload.hasRoom;
    return (
        <fieldset
            aria-label="Audio clips"
            className={
                actionsOnly
                    ? "polli:contents"
                    : "polli:m-0 polli:w-full polli:min-w-0 polli:border-0 polli:p-0"
            }
            {...upload.dropProps}
        >
            <div
                className={
                    actionsOnly
                        ? "polli:contents"
                        : "polli:flex polli:flex-wrap polli:items-start polli:gap-3"
                }
            >
                {!actionsOnly &&
                    value.map((file, i) => (
                        <UploadedFileTile
                            modality="audio"
                            key={`${file.name}-${file.lastModified}-${i}`}
                            file={file}
                            onClipDuration={onClipDuration}
                            disabled={disabled || busy}
                            onRemove={() => upload.removeFile(i)}
                        />
                    ))}
                {canAdd && (
                    <>
                        <input
                            hidden
                            ref={upload.inputRef}
                            type="file"
                            accept={accept}
                            multiple={maxFiles > 1}
                            disabled={busy || disabled}
                            aria-label={inputLabel}
                            onChange={upload.onInputChange}
                        />
                        {!busy && (
                            <button
                                type="button"
                                aria-label={inputLabel}
                                className={mediaActionTileClass(disabled)}
                                {...mediaTileTint(tileModality)}
                                disabled={disabled}
                                onClick={upload.openPicker}
                            >
                                <MediaFileIcon modality={tileModality} />
                                <span>{importLabel ?? "Audio"}</span>
                            </button>
                        )}
                        <AudioRecorder
                            disabled={disabled}
                            maxBytes={maxSizeBytes}
                            onBusyChange={changeBusy}
                            onRecord={(file) => upload.addFiles([file])}
                        />
                    </>
                )}
            </div>
            {upload.error && (
                <Text role="alert" size="sm">
                    {upload.error}
                </Text>
            )}
        </fieldset>
    );
}
