import {
    Button,
    CheckIcon,
    ChevronIcon,
    Dropdown,
    DropdownItem,
} from "@pollinations/ui";
import type { KeyboardEvent, ReactNode } from "react";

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

    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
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

export function SortMenu<T extends string>({
    label,
    labels,
    value,
    onChange,
    children,
}: {
    label: string;
    labels: Partial<Record<T, string>>;
    value: T;
    onChange: (sort: T) => void;
    children: ReactNode;
}) {
    const selectedLabel = labels[value] ?? value.replaceAll("-", " ");
    return (
        <Dropdown
            align="end"
            className="catalog-filter-menu w-48 p-1"
            trigger={(open) => (
                <Button
                    type="button"
                    size="md"
                    intent="neutral"
                    aria-label={`${label} by ${selectedLabel}`}
                    title={`Sort: ${selectedLabel}`}
                    className="w-20 shrink-0 justify-center gap-1 px-2"
                >
                    <span
                        aria-hidden="true"
                        className="inline-flex w-11 items-center justify-center gap-1"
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
                    className="flex flex-col"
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
                            className="catalog-filter-option"
                        >
                            {labels[option]}
                            <CheckIcon
                                aria-hidden="true"
                                className={`ml-auto h-3.5 w-3.5 shrink-0 ${value === option ? "" : "invisible"}`}
                            />
                        </DropdownItem>
                    ))}
                </div>
            )}
        </Dropdown>
    );
}
