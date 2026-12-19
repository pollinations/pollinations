import { type RefObject, useEffect, useState } from "react";

export type HideOnScrollOptions = {
    /** Only follow scrolling while true. */
    enabled?: boolean;
    /** Scroll container; the window when omitted. */
    targetRef?: RefObject<HTMLElement | null>;
    /** Below this offset the header stays visible. */
    topThreshold?: number;
    /** Scroll distance that flips the header, so small moves don't flicker. */
    delta?: number;
};

export type HideOnScroll = {
    hidden: boolean;
    reveal: () => void;
};

function scrollTopFor(target: HTMLElement | Window) {
    return target === window
        ? window.scrollY
        : (target as HTMLElement).scrollTop;
}

/**
 * Hides a sticky header while the page scrolls down and shows it again on the
 * way up, near the top, or when the caller reveals it (e.g. on focus).
 */
export function useHideOnScroll({
    enabled = true,
    targetRef,
    topThreshold = 16,
    delta = 8,
}: HideOnScrollOptions = {}): HideOnScroll {
    const [hidden, setHidden] = useState(false);

    useEffect(() => {
        if (!enabled || typeof window === "undefined") {
            setHidden(false);
            return;
        }

        const target = targetRef?.current ?? window;
        let lastScrollTop = scrollTopFor(target);
        let frameId = 0;

        const handleScroll = () => {
            if (frameId) return;

            frameId = window.requestAnimationFrame(() => {
                frameId = 0;
                const nextScrollTop = scrollTopFor(target);
                const moved = nextScrollTop - lastScrollTop;

                if (nextScrollTop < topThreshold) {
                    setHidden(false);
                } else if (moved > delta) {
                    setHidden(true);
                } else if (moved < -delta) {
                    setHidden(false);
                }

                lastScrollTop = nextScrollTop;
            });
        };

        target.addEventListener("scroll", handleScroll, { passive: true });

        return () => {
            if (frameId) window.cancelAnimationFrame(frameId);
            target.removeEventListener("scroll", handleScroll);
        };
    }, [enabled, targetRef, topThreshold, delta]);

    return { hidden, reveal: () => setHidden(false) };
}
