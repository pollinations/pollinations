import { useEffect, useState } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * The reduced-motion readout at first mount. False on the server and on
 * browsers without `matchMedia` (older engines fall back to motion, the
 * pre-hook behaviour), so the page never throws for a missing API.
 */
export function usePrefersReducedMotion(): boolean {
    const [reduced, setReduced] = useState(false);

    useEffect(() => {
        // A one-shot read at mount, like the inline `window.matchMedia` checks
        // this replaces: the value is not watched for changes, so browsers
        // without `matchMedia.addEventListener` (older Safari) behave as
        // before.
        setReduced(window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false);
    }, []);

    return reduced;
}
