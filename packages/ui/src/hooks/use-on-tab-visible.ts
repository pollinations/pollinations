import { useEffect, useRef } from "react";

/** Calls `onVisible` each time the visitor comes back to the tab. */
export function useOnTabVisible(
    onVisible: () => void,
    { enabled = true }: { enabled?: boolean } = {},
): void {
    const callback = useRef(onVisible);
    useEffect(() => {
        callback.current = onVisible;
    }, [onVisible]);
    useEffect(() => {
        if (!enabled) return;
        const listener = () => {
            if (document.visibilityState === "visible") callback.current();
        };
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
    }, [enabled]);
}
