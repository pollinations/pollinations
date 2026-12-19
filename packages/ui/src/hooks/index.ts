// Re-exported because UseFileQueueOptions embeds them; keeps the hooks entry
// self-contained for consumers that type against its options and callbacks.
export type {
    PartitionOptions,
    RejectedFile,
    RejectReason,
} from "../lib/partition-files.ts";
export {
    type ColorMode,
    setColorMode,
    useColorMode,
} from "./use-color-mode.ts";
export {
    type CopyValue,
    type UseCopyToClipboardOptions,
    type UseCopyToClipboardValue,
    useCopyToClipboard,
} from "./use-copy-to-clipboard.ts";
export { useFileDropGuard } from "./use-file-drop-guard.ts";
export {
    type UseFileQueueOptions,
    type UseFileQueueValue,
    useFileQueue,
} from "./use-file-queue.ts";
export {
    type UseHideOnScrollOptions,
    type UseHideOnScrollValue,
    useHideOnScroll,
} from "./use-hide-on-scroll.ts";
export {
    isPreviewableImage,
    type UseImageThumbnailValue,
    useImageThumbnail,
} from "./use-image-thumbnail.ts";
export {
    type UseMediaPlaybackOptions,
    type UseMediaPlaybackValue,
    useMediaPlayback,
} from "./use-media-playback.ts";
export {
    categoryLabel,
    type UseModelCategoryOptions,
    type UseModelCategoryValue,
    useModelCategory,
} from "./use-model-category.ts";
export { useObjectUrl } from "./use-object-url.ts";
export { useOnline } from "./use-online.ts";
export {
    type RecorderState,
    type RecordingCapture,
    type UseRecorderOptions,
    type UseRecorderValue,
    useRecorder,
} from "./use-recorder.ts";
export {
    type UseRecordingMeterOptions,
    type UseRecordingMeterValue,
    useRecordingMeter,
} from "./use-recording-meter.ts";
export { useScrollLock } from "./use-scroll-lock.ts";
export {
    type UseVideoPlaybackValue,
    useVideoPlayback,
} from "./use-video-playback.ts";
