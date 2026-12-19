import { useEffect, useRef, useState } from "react";

/** Text to copy, or a (possibly async) producer of it. */
export type CopyToClipboardValue = string | (() => string | Promise<string>);

export type UseCopyToClipboardOptions = {
    /** How long `copied` stays true after a successful copy. */
    resetMs?: number;
    onCopied?: () => void;
    onCopyError?: (error: unknown) => void;
};

export type UseCopyToClipboardResult = {
    /** True briefly after a successful copy, then resets on its own. */
    copied: boolean;
    /** Copy a value; resolves true on success, false on failure. */
    copy: (value: CopyToClipboardValue) => Promise<boolean>;
    /** Clear `copied` (and its pending reset) immediately. */
    reset: () => void;
};

/** How long the check shows, the same for every copy button. */
const DEFAULT_RESET_MS = 1500;

/**
 * Clipboard copy with a transient `copied` state. Async values start their
 * clipboard write inside the caller's click (via a promised ClipboardItem)
 * so Safari does not lose the user gesture while the value is fetched, and
 * fall back to `writeText` when that representation is rejected.
 */
export function useCopyToClipboard(
    options: UseCopyToClipboardOptions = {},
): UseCopyToClipboardResult {
    const { resetMs = DEFAULT_RESET_MS, onCopied, onCopyError } = options;
    const [copied, setCopied] = useState(false);
    const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
        },
        [],
    );

    function reset(): void {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
        setCopied(false);
    }

    async function copy(value: CopyToClipboardValue): Promise<boolean> {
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
            timeoutRef.current = setTimeout(() => setCopied(false), resetMs);
            return true;
        } catch (error) {
            onCopyError?.(error);
            return false;
        }
    }

    return { copied, copy, reset };
}
