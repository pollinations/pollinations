import type { RefObject } from "react";
import { cn } from "../lib/cn.ts";
import { XIcon } from "../primitives/icons/index.tsx";

/** Clears the typed text and keeps the cursor in the field. */
export function SearchClearButton({
    inputRef,
    onClear,
    className,
}: {
    inputRef: RefObject<HTMLInputElement | null>;
    onClear: () => void;
    className?: string;
}) {
    return (
        <button
            type="button"
            aria-label="Clear search"
            className={cn(
                "polli-control polli:flex polli:size-7 polli:shrink-0 polli:cursor-pointer polli:items-center polli:justify-center polli:rounded polli:text-theme-text-muted polli:transition-colors polli:hover:bg-theme-text-muted/12 polli:hover:text-theme-text-strong",
                className,
            )}
            // Pressing the button must not blur the field first.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
                onClear();
                inputRef.current?.focus();
            }}
        >
            <XIcon className="polli:size-4" />
        </button>
    );
}
