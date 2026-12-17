import { useCallback, useEffect, useRef, useState } from "react";

export type CopyValue = string | (() => string | Promise<string>);

/** How long `copied` stays true after a copy. */
export const COPIED_MS = 1500;

export type UseCopyToClipboardOptions = {
    onCopied?: () => void;
    onCopyError?: (error: unknown) => void;
};

/** Copies text, or text that resolves later, and reports `copied` for a moment. */
export function useCopyToClipboard({
    onCopied,
    onCopyError,
}: UseCopyToClipboardOptions = {}): {
    copied: boolean;
    copy: (value: CopyValue) => Promise<void>;
} {
    const [copied, setCopied] = useState(false);
    const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const callbacks = useRef({ onCopied, onCopyError });
    callbacks.current = { onCopied, onCopyError };

    useEffect(
        () => () => {
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
        },
        [],
    );

    const copy = useCallback(async (value: CopyValue) => {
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
            callbacks.current.onCopied?.();
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
            timeoutRef.current = setTimeout(() => setCopied(false), COPIED_MS);
        } catch (error) {
            callbacks.current.onCopyError?.(error);
        }
    }, []);

    return { copied, copy };
}
