import { type RefObject, useEffect, useState } from "react";

function scrollTopFor(target: HTMLElement | Window) {
    return target === window
        ? window.scrollY
        : (target as HTMLElement).scrollTop;
}

/**
 * True while a header should be tucked away: scrolling down hides it, scrolling
 * up or reaching the top shows it. Listens to `scrollTargetRef`, else the window.
 */
export function useHideOnScroll(
    enabled: boolean,
    scrollTargetRef?: RefObject<HTMLElement | null>,
): [hidden: boolean, setHidden: (hidden: boolean) => void] {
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

    return [hidden, setHidden];
}
