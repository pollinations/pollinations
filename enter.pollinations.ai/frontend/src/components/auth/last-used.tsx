import type { ReactNode } from "react";

/** Marks the sign-in button that last opened an account on this device. */
export function LastUsed({
    shown,
    children,
}: {
    shown: boolean;
    children: ReactNode;
}) {
    if (!shown) return children;
    return (
        <div className="relative w-full">
            {children}
            <span className="pointer-events-none absolute -top-2 right-3 rounded-full bg-theme-bg-pale px-2 py-0.5 text-micro font-medium text-theme-text-soft shadow-sm">
                Last used
            </span>
        </div>
    );
}
