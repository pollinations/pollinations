import type { ReactNode } from "react";
import { TabButton } from "../../primitives/TabButton.tsx";

export type ModelFilterTabsProps = {
    ariaLabel: string;
    filters: readonly {
        value: string;
        label: string;
        title?: string;
        active: boolean;
        disabled?: boolean;
    }[];
    onFilter: (value: string) => void;
    children?: ReactNode;
};

export function ModelFilterTabs({
    ariaLabel,
    filters,
    onFilter,
    children,
}: ModelFilterTabsProps) {
    if (filters.length < 2) return null;
    return (
        <fieldset
            aria-label={ariaLabel}
            className="polli:sticky polli:top-0 polli:z-10 polli:mb-1 polli:flex polli:min-w-0 polli:flex-wrap polli:gap-1 polli:border-b polli:border-theme-text-muted/20 polli:bg-surface-menu polli:pt-1 polli:pr-px polli:pb-2 polli:pl-1"
        >
            {filters.map(({ value, label, title, active, disabled }) => (
                <TabButton
                    key={value}
                    active={active}
                    disabled={disabled}
                    size="sm"
                    title={title}
                    className="polli:min-h-9 polli:max-sm:px-2 polli:max-sm:text-xs"
                    onClick={() => onFilter(value)}
                >
                    {label}
                </TabButton>
            ))}
            {children}
        </fieldset>
    );
}
