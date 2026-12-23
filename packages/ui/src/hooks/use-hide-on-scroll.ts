import { type RefObject, useEffect, useState } from "react";

export type UseHideOnScrollOptions = {
    enabled?: boolean;
    /** The scrolling element; the window without one. */
    scrollTargetRef?: RefObject<HTMLElement | null>;
};

export type UseHideOnScrollResult = {
    /** True after scrolling down, false after scrolling up or near the top. */
    hidden: boolean;
    show: () => void;
};

function scrollTopFor(target: HTMLElement | Window) {
    return target === window
        ? window.scrollY
        : (target as HTMLElement).scrollTop;
}

export function useHideOnScroll({
    enabled = true,
    scrollTargetRef,
}: UseHideOnScrollOptions = {}): UseHideOnScrollResult {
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
