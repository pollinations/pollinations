import { useCallback, useEffect, useRef, useState } from "react";

export type CopyValue = string | (() => string | Promise<string>);

export type CopyToClipboardOptions = {
    /** How long `copied` stays true, in ms. */
    resetAfterMs?: number;
    onCopied?: () => void;
    onCopyError?: (error: unknown) => void;
};

export type CopyToClipboard = {
    copied: boolean;
    copy: () => Promise<void>;
};

/**
 * Copies a string, or the text/plain representation of a promise of one, and
 * reports the copy for `resetAfterMs`. Begin the write inside the click: a
 * promised value is written as a `ClipboardItem` so Safari keeps the user
 * gesture, falling back to a plain text write where that is unsupported.
 */
export function useCopyToClipboard(
    value: CopyValue,
    { resetAfterMs = 1500, onCopied, onCopyError }: CopyToClipboardOptions = {},
): CopyToClipboard {
    const [copied, setCopied] = useState(false);
    const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
        },
        [],
    );

    const copy = useCallback(async () => {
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
            timeoutRef.current = setTimeout(
                () => setCopied(false),
                resetAfterMs,
            );
        } catch (error) {
            onCopyError?.(error);
        }
    }, [value, resetAfterMs, onCopied, onCopyError]);

    return { copied, copy };
}
