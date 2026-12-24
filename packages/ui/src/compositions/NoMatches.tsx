import type { ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { EmptyState } from "./EmptyState.tsx";

export type NoMatchesProps = {
    /** What was searched, in the plural: "keys", "apps". */
    things: string;
    query: string;
    /** Omit when there is nothing to clear, such as filters set elsewhere. */
    onClear?: () => void;
    clearLabel?: string;
    /** A better way forward than clearing, shown first. */
    children?: ReactNode;
};

/** The one message for a search or filter that leaves nothing to show. */
export function NoMatches({
    things,
    query,
    onClear,
    clearLabel = "Clear search",
    children,
}: NoMatchesProps) {
    const text = query.trim();
    return (
        <EmptyState>
            {`No ${things} match ${text ? `“${text}”` : "these filters"}.`}
            {(children || onClear) && (
                <span className="polli:mt-4 polli:flex polli:flex-wrap polli:justify-center polli:gap-2">
                    {children}
                    {onClear && (
                        <Button intent="neutral" onClick={onClear}>
                            {clearLabel}
                        </Button>
                    )}
                </span>
            )}
        </EmptyState>
    );
}
