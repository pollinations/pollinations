import { type RefObject, useEffect, useState } from "react";

export type UseHideOnScrollOptions = {
    /** When false, the header never hides. Defaults to true. */
    enabled?: boolean;
    /** Scrollable element to watch; the window when omitted. */
    scrollTargetRef?: RefObject<HTMLElement | null>;
    /** Always show while scrolled less than this many pixels from the top. */
    topOffset?: number;
    /** Minimum scroll delta (px) in one frame that flips visibility. */
    threshold?: number;
};

export type UseHideOnScrollResult = {
    /** True after scrolling down past the threshold; false near the top or
     * after scrolling up. */
    hidden: boolean;
    /** Force visible, e.g. when focus enters the header. */
    show: () => void;
};

function scrollTopFor(target: HTMLElement | Window): number {
    return target === window
        ? window.scrollY
        : (target as HTMLElement).scrollTop;
}

/**
 * Hide-on-scroll-down / show-on-scroll-up state for a sticky header, driven
 * by requestAnimationFrame-throttled scroll events on the window or a
 * scrollable element.
 */
export function useHideOnScroll(
    options: UseHideOnScrollOptions = {},
): UseHideOnScrollResult {
    const {
        enabled = true,
        scrollTargetRef,
        topOffset = 16,
        threshold = 8,
    } = options;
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

                if (nextScrollTop < topOffset) {
                    setHidden(false);
                } else if (delta > threshold) {
                    setHidden(true);
                } else if (delta < -threshold) {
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
    }, [enabled, scrollTargetRef, topOffset, threshold]);

    return { hidden, show: () => setHidden(false) };
}
