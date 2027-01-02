import type { ComponentType, KeyboardEvent } from "react";
import { Button } from "../primitives/Button.tsx";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { Dropdown } from "../primitives/Dropdown.tsx";
import { DropdownItem } from "../primitives/DropdownItem.tsx";
import { CheckIcon, SortIcon } from "../primitives/icons/index.tsx";
import { StableLabel } from "../primitives/StableLabel.tsx";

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

export type SortOption = {
    /** One or two words: the button shows it too. */
    label: string;
    icon: ComponentType<{ className?: string }>;
};

export type SortMenuProps<T extends string> = {
    label: string;
    /** The orders to offer, with the default first. */
    options: Partial<Record<T, SortOption>>;
    value: NoInfer<T>;
    onChange: (sort: T) => void;
};

export function SortMenu<T extends string>({
    label,
    options,
    value,
    onChange,
}: SortMenuProps<T>) {
    const choices = Object.entries(options) as [T, SortOption][];
    // A link can carry an order the menu doesn't offer.
    const selected: SortOption | undefined = options[value];
    const Icon = selected?.icon ?? SortIcon;
    return (
        <Dropdown
            align="end"
            className="polli:mt-1.5 polli:w-48 polli:p-1"
            trigger={(open) => (
                <Button
                    type="button"
                    size="md"
                    intent="neutral"
                    aria-label={
                        selected ? `${label} by ${selected.label}` : label
                    }
                    className="polli:min-h-10 polli:shrink-0 polli:gap-2 polli:px-3"
                >
                    <StableLabel
                        text={selected?.label ?? "Sort"}
                        options={choices.map(([, { label }]) => label)}
                        prefix={<Icon className="polli:size-4" />}
                    />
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
                    {choices.map(([option, { label }]) => (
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
                            {label}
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
