import { type RefObject, useEffect, useState } from "react";

export type UseHideOnScrollOptions = {
    /** When false, the header stays visible. */
    enabled?: boolean;
    /** Scroll container; defaults to the window. */
    scrollTargetRef?: RefObject<HTMLElement | null>;
};

export type UseHideOnScrollValue = {
    /** True after scrolling down past the threshold, false again scrolling up. */
    hidden: boolean;
    /** Reveal the header, e.g. when focus moves into it. */
    show: () => void;
};

function scrollTopFor(target: HTMLElement | Window) {
    return target === window
        ? window.scrollY
        : (target as HTMLElement).scrollTop;
}

/**
 * Hides a sticky header while scrolling down past a threshold and reveals it
 * on the way back up, so the content keeps the screen. Scroll events are
 * sampled once per animation frame.
 */
export function useHideOnScroll({
    enabled = false,
    scrollTargetRef,
}: UseHideOnScrollOptions): UseHideOnScrollValue {
    const [hidden, setHidden] = useState(false);

    useEffect(() => {
        if (!enabled || typeof window === "undefined") {
            setHidden(false);
            return;
        }

        const target = scrollTargetRef?.current ?? window;
        let lastScrollTop = scrollTopFor(target);
        let frameId = 0;

        const handleScroll = () => {
            if (frameId) return;

            frameId = window.requestAnimationFrame(() => {
                frameId = 0;
                const nextScrollTop = scrollTopFor(target);
                const delta = nextScrollTop - lastScrollTop;

                if (nextScrollTop < 16) {
                    setHidden(false);
                } else if (delta > 8) {
                    setHidden(true);
                } else if (delta < -8) {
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
    }, [enabled, scrollTargetRef]);

    return { hidden, show: () => setHidden(false) };
}
