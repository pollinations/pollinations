import {
    type ChangeEvent,
    type RefObject,
    useEffect,
    useId,
    useRef,
} from "react";
import { acquireDocumentFileDropGuard } from "../lib/document-file-drop-guard.ts";
import {
    type UseFileDropOptions,
    type UseFileDropResult,
    useFileDrop,
} from "./use-file-drop.ts";

export type UseFileUploadOptions = UseFileDropOptions;

export type UseFileUploadResult = UseFileDropResult & {
    /** Attach to the hidden `<input type="file">`. */
    inputRef: RefObject<HTMLInputElement | null>;
    /** Stable id pairing a `<label htmlFor>` with that input. */
    inputId: string;
    /** Open the native file picker (for a button-driven control). */
    openPicker: () => void;
    /** Input `onChange`: adds the picked files and clears the input. */
    onInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
};

/**
 * A complete upload control's logic: `useFileDrop` intake plus the native
 * file picker, and a document guard so a near-miss drop cannot navigate
 * the browser away from the app (shared by all mounted upload controls).
 */
export function useFileUpload(
    options: UseFileUploadOptions,
): UseFileUploadResult {
    const drop = useFileDrop(options);
    const inputRef = useRef<HTMLInputElement>(null);
    const inputId = useId();

    useEffect(() => acquireDocumentFileDropGuard(document), []);

    return {
        ...drop,
        inputRef,
        inputId,
        openPicker: () => inputRef.current?.click(),
        onInputChange: (event) => {
            drop.addFiles(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
        },
    };
}
