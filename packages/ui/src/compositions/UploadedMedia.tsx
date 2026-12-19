import { type ReactNode, useCallback } from "react";
import { useImageThumbnail } from "../hooks/use-image-thumbnail.ts";
import { useObjectUrl } from "../hooks/use-object-url.ts";
import { mediaTileTint, type TileModality } from "../lib/media-action-tile.ts";
import {
    type PartitionOptions,
    partitionFiles,
    type RejectedFile,
} from "../lib/partition-files.ts";
import { IconButton } from "../primitives/IconButton.tsx";
import { ImageIcon, XIcon } from "../primitives/icons/index.tsx";
import { MediaPlayer } from "./MediaPlayer.tsx";

type MediaKind = Exclude<TileModality, "mixed">;

function fileMediaKind(
    file: File,
    fallback?: TileModality,
): MediaKind | undefined {
    const type = file.type.split("/")[0];
    if (type === "image" || type === "video" || type === "audio") return type;
    if (/\.(mp4|mov|webm|mkv)$/i.test(file.name)) return "video";
    return fallback === "mixed" ? undefined : fallback;
}

function MediaRemoveButton({
    file,
    kind,
    onRemove,
}: {
    file: File;
    kind?: MediaKind;
    onRemove?: () => void;
}) {
    if (!onRemove) return null;
    return (
        <IconButton
            variant="ghost"
            aria-label={`Remove ${file.name}`}
            aria-description={kind}
            className="polli-upload-remove polli:absolute polli:top-1 polli:right-1 polli:z-10 polli:size-7 polli:rounded-full polli:bg-[rgb(0_0_0/0.65)] polli:text-[#fff] polli:hover:bg-[rgb(0_0_0/0.85)] polli:hover:text-[#fff]"
            onClick={onRemove}
        >
            <XIcon className="polli:size-3.5" />
        </IconButton>
    );
}

function UploadedClipPlayer({
    file,
    video,
    disabled,
    onDuration,
}: {
    file: File;
    disabled: boolean;
    video: boolean;
    onDuration?: (seconds: number | null) => void;
}) {
    const url = useObjectUrl(file);
    return (
        <MediaPlayer
            src={url}
            label={file.name}
            video={video}
            tileModality={video ? "video" : "audio"}
            disabled={disabled || !url}
            onDuration={onDuration}
        />
    );
}

function PreviewPlaceholder({ icon }: { icon: ReactNode }) {
    return (
        <div className="polli:flex polli:size-full polli:items-center polli:justify-center polli:text-[color:var(--polli-media-icon,var(--polli-color-text-soft))]">
            {icon}
        </div>
    );
}

function FilePreview({
    file,
    placeholderIcon,
}: {
    file: File;
    placeholderIcon: ReactNode;
}) {
    const { canvasRef, canPreview, size } = useImageThumbnail(file);

    if (!canPreview) {
        return <PreviewPlaceholder icon={placeholderIcon} />;
    }

    return (
        <canvas
            ref={canvasRef}
            role="img"
            aria-label={file.name}
            className="polli:block polli:size-full"
            width={size}
            height={size}
        />
    );
}

export function UploadedFileTile({
    file,
    modality,
    disabled = false,
    onRemove,
    onClipDuration,
    previewIcon,
    drop,
}: {
    file: File;
    modality?: TileModality;
    disabled?: boolean;
    onRemove: () => void;
    onClipDuration?: (file: File, seconds: number | null) => void;
    previewIcon?: ReactNode;
    /** Keep a separately rendered preview a drop target for its original input. */
    drop?: PartitionOptions & {
        value: File[];
        onChange: (files: File[]) => void;
        onReject?: (files: RejectedFile[]) => void;
    };
}) {
    const kind = fileMediaKind(file, modality);
    const reportDuration = useCallback(
        (seconds: number | null) => onClipDuration?.(file, seconds),
        [file, onClipDuration],
    );
    return (
        <fieldset
            aria-label={file.name}
            title={file.name}
            onDragOver={drop && ((event) => event.preventDefault())}
            onDrop={
                drop &&
                ((event) => {
                    event.preventDefault();
                    if (disabled) return;
                    const { accepted, rejected } = partitionFiles(
                        Array.from(event.dataTransfer.files),
                        drop.value,
                        drop,
                    );
                    if (accepted.length)
                        drop.onChange([...drop.value, ...accepted]);
                    if (rejected.length) drop.onReject?.(rejected);
                })
            }
            className="polli-upload-tile polli:relative polli:m-0 polli:w-20 polli:min-w-0 polli:shrink-0 polli:border-0 polli:p-0"
        >
            {kind === "video" || kind === "audio" ? (
                <UploadedClipPlayer
                    file={file}
                    video={kind === "video"}
                    disabled={disabled}
                    onDuration={onClipDuration && reportDuration}
                />
            ) : (
                <div
                    className="polli:relative polli:box-border polli:size-20 polli:overflow-hidden polli:rounded-xl polli:border-2 polli:border-theme-border polli:bg-theme-bg-pale"
                    {...mediaTileTint(kind)}
                >
                    <FilePreview
                        file={file}
                        placeholderIcon={
                            previewIcon ?? (
                                <ImageIcon className="polli:size-5" />
                            )
                        }
                    />
                </div>
            )}
            <span className="polli:sr-only">{file.name}</span>
            <MediaRemoveButton
                file={file}
                kind={kind}
                onRemove={disabled ? undefined : onRemove}
            />
        </fieldset>
    );
}
