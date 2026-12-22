import { useEffect, useRef, useState } from "react";

/** Text to copy, or a function that returns it, possibly after a request. */
export type CopyValue = string | (() => string | Promise<string>);

export type UseCopyToClipboardOptions = {
    /** How long `copied` stays true. */
    resetAfterMs?: number;
    onCopied?: () => void;
    onError?: (error: unknown) => void;
};

export type UseCopyToClipboardResult = {
    copied: boolean;
    /** Call from a click or key handler, so the browser allows the write. */
    copy: (value: CopyValue) => Promise<void>;
};

export function useCopyToClipboard({
    resetAfterMs = 1500,
    onCopied,
    onError,
}: UseCopyToClipboardOptions = {}): UseCopyToClipboardResult {
    const [copied, setCopied] = useState(false);
    const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timeout.current) clearTimeout(timeout.current);
        },
        [],
    );

    async function copy(value: CopyValue) {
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
            if (timeout.current) clearTimeout(timeout.current);
            timeout.current = setTimeout(() => setCopied(false), resetAfterMs);
        } catch (error) {
            onError?.(error);
        }
    }

    return { copied, copy };
}
