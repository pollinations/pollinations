import type { KeyboardEvent, ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { Button } from "../primitives/Button.tsx";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { Dropdown } from "../primitives/Dropdown.tsx";
import { DropdownItem } from "../primitives/DropdownItem.tsx";
import { CheckIcon } from "../primitives/icons/index.tsx";

function handleSortMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Home" &&
        event.key !== "End"
    ) {
        return;
    }

    const items = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>(
            '[role="menuitemradio"]',
        ),
    );
    if (items.length === 0) return;

    const currentIndex = items.indexOf(event.target as HTMLElement);
    const nextIndex =
        event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : event.key === "ArrowDown"
                ? (currentIndex + 1) % items.length
                : (currentIndex - 1 + items.length) % items.length;

    event.preventDefault();
    items[nextIndex]?.focus();
}

export type SortMenuProps<T extends string> = {
    label: string;
    labels: Partial<Record<T, string>>;
    value: NoInfer<T>;
    onChange: (sort: T) => void;
    /** Reserve a fixed width for icon-only triggers. */
    compact?: boolean;
    size?: "sm" | "md";
    children: ReactNode;
};

export function SortMenu<T extends string>({
    label,
    labels,
    value,
    onChange,
    compact,
    size = "md",
    children,
}: SortMenuProps<T>) {
    const selectedLabel = labels[value] ?? value.replaceAll("-", " ");
    return (
        <Dropdown
            align="end"
            className="polli:mt-1.5 polli:w-48 polli:p-1"
            trigger={(open) => (
                <Button
                    type="button"
                    size={size}
                    intent="neutral"
                    aria-label={`${label} by ${selectedLabel}`}
                    title={`Sort: ${selectedLabel}`}
                    className={cn(
                        "polli:shrink-0",
                        size === "sm" ? "polli:min-h-8" : "polli:min-h-10",
                        compact
                            ? "polli:gap-1 polli:px-2"
                            : "polli:gap-2 polli:px-3",
                        compact &&
                            (size === "sm" ? "polli:min-w-16" : "polli:w-20"),
                    )}
                >
                    <span
                        aria-hidden="true"
                        className={cn(
                            "polli:inline-flex polli:items-center polli:justify-center polli:gap-1",
                            compact && size === "md" && "polli:w-11",
                        )}
                    >
                        {children}
                    </span>
                    <ChevronIcon expanded={open} />
                </Button>
            )}
        >
            {(close) => (
                <div
                    role="menu"
                    aria-label={label}
                    onKeyDown={handleSortMenuKeyDown}
                    className="polli:flex polli:flex-col"
                >
                    {(Object.keys(labels) as T[]).map((option) => (
                        <DropdownItem
                            key={option}
                            type="button"
                            role="menuitemradio"
                            aria-checked={value === option}
                            onClick={() => {
                                onChange(option);
                                close();
                            }}
                            className="polli:min-h-8 polli:rounded-md polli:px-2.5 polli:py-1.5 polli:font-normal"
                        >
                            {labels[option]}
                            <CheckIcon
                                aria-hidden="true"
                                className={`polli:ml-auto polli:size-3.5 polli:shrink-0 ${value === option ? "" : "polli:invisible"}`}
                            />
                        </DropdownItem>
                    ))}
                </div>
            )}
        </Dropdown>
    );
}
