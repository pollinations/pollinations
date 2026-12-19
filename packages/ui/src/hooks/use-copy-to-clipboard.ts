import { useEffect, useRef, useState } from "react";

export type CopyValue = string | (() => string | Promise<string>);

/** How long the check shows, the same for every copy button. */
const COPIED_MS = 1500;

export type UseCopyToClipboardOptions = {
    value: CopyValue;
    onCopied?: () => void;
    onCopyError?: (error: unknown) => void;
};

export type UseCopyToClipboardValue = {
    /** True for a moment after a successful write. */
    copied: boolean;
    /** Write the value to the clipboard, then flag `copied`. */
    copy: () => Promise<void>;
};

/**
 * Clipboard state for a copy button: writes a string (or a lazily produced,
 * possibly async string) and keeps a short `copied` flag. Errors go to
 * `onCopyError`; a thrown value never marks the copy as done.
 */
export function useCopyToClipboard({
    value,
    onCopied,
    onCopyError,
}: UseCopyToClipboardOptions): UseCopyToClipboardValue {
    const [copied, setCopied] = useState(false);
    const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
        },
        [],
    );

    async function copy() {
        try {
            const text = typeof value === "function" ? value() : value;
            const clipboard = navigator.clipboard;
            if (typeof text === "string") {
                await clipboard.writeText(text);
            } else if (
                typeof ClipboardItem === "function" &&
                typeof clipboard.write === "function"
            ) {
                // Begin the write within the click. Waiting for a network
                // response first can lose the user gesture on Safari.
                const blob = text.then(
                    (content) => new Blob([content], { type: "text/plain" }),
                );
                // Observe rejection even if constructing or writing the item
                // throws before Promise.all can attach its handlers.
                void blob.catch(() => {});
                try {
                    await Promise.all([
                        blob,
                        clipboard.write([
                            new ClipboardItem({ "text/plain": blob }),
                        ]),
                    ]);
                } catch {
                    // Some browsers expose write but reject a promised
                    // representation. Try text when the payload is available;
                    // the browser still decides whether to allow the write.
                    await clipboard.writeText(await text);
                }
            } else {
                await clipboard.writeText(await text);
            }
            setCopied(true);
            onCopied?.();
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
            timeoutRef.current = setTimeout(() => setCopied(false), COPIED_MS);
        } catch (error) {
            onCopyError?.(error);
        }
    }

    return { copied, copy };
}
