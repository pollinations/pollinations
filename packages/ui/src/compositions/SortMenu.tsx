import type { ComponentType } from "react";
import { Button } from "../primitives/Button.tsx";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { Dropdown } from "../primitives/Dropdown.tsx";
import { SortIcon } from "../primitives/icons/index.tsx";
import { StableLabel } from "../primitives/StableLabel.tsx";
import { ChoiceList } from "./ChoiceList.tsx";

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
                <ChoiceList
                    label={label}
                    choices={choices.map(([option, { label }]) => ({
                        value: option,
                        label,
                        checked: value === option,
                    }))}
                    onPick={(option) => {
                        onChange(option as T);
                        close();
                    }}
                />
            )}
        </Dropdown>
    );
}
