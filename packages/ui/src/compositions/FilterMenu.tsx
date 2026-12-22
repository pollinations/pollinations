import type { ComponentType } from "react";
import { cn } from "../lib/cn.ts";
import { Button } from "../primitives/Button.tsx";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { Dropdown } from "../primitives/Dropdown.tsx";
import { XIcon } from "../primitives/icons/index.tsx";
import { ChoiceList } from "./ChoiceList.tsx";

export type FilterOption = {
    value: string;
    label: string;
    icon?: ComponentType<{ className?: string }>;
    /** Nothing would match it with the other filters in place. */
    disabled?: boolean;
};

export type FilterMenuProps = {
    label: string;
    options: FilterOption[];
    /** The chosen values; empty means the filter is off. */
    value: readonly string[];
    onChange: (value: string[]) => void;
    /** Several values can be on together; none ticked means all, so no "All". */
    multiple?: boolean;
    /** One value is always chosen, so there is no "All". */
    required?: boolean;
};

const ALL = "";

/**
 * One filter of a list: the button names it and shows what is chosen, with a
 * cross to remove it.
 */
export function FilterMenu({
    label,
    options,
    value,
    onChange,
    multiple,
    required,
}: FilterMenuProps) {
    const only =
        value.length === 1
            ? options.find((option) => option.value === value[0])
            : undefined;
    const chosen =
        value.length > 1 ? String(value.length) : (only?.label ?? value[0]);
    const Icon = only?.icon;
    const removable = Boolean(chosen) && !required;
    return (
        <span className="polli:relative polli:inline-flex polli:max-w-full">
            <Dropdown
                className="polli:mt-1.5 polli:min-w-40 polli:max-w-72 polli:p-1"
                trigger={(open) => (
                    <Button
                        type="button"
                        size="sm"
                        intent="neutral"
                        // Nothing to offer: keep its place, but never open empty.
                        disabled={options.length === 0}
                        aria-label={
                            chosen
                                ? `Filter by ${label}: ${chosen}`
                                : `Filter by ${label}`
                        }
                        className={cn(
                            "polli:min-h-8 polli:max-w-full polli:gap-1.5",
                            removable && "polli:pr-8",
                        )}
                    >
                        {chosen ? (
                            <span className="polli:inline-flex polli:min-w-0 polli:items-center polli:gap-1 polli:font-normal">
                                {label}:
                                {Icon && (
                                    <Icon className="polli:size-3.5 polli:shrink-0" />
                                )}
                                <span className="polli:truncate polli:font-semibold polli:text-theme-text-strong">
                                    {chosen}
                                </span>
                            </span>
                        ) : (
                            <span className="polli:font-normal">{label}</span>
                        )}
                        {!removable && <ChevronIcon expanded={open} />}
                    </Button>
                )}
            >
                {(close) => (
                    <ChoiceList
                        label={label}
                        multiple={multiple}
                        choices={[
                            ...(required || multiple
                                ? []
                                : [{ value: ALL, label: "All" }]),
                            ...options,
                        ].map((option) => ({
                            ...option,
                            checked:
                                option.value === ALL
                                    ? value.length === 0
                                    : value.includes(option.value),
                        }))}
                        onPick={(picked) => {
                            if (picked === ALL) onChange([]);
                            else if (!multiple) onChange([picked]);
                            else if (value.includes(picked))
                                onChange(
                                    value.filter((item) => item !== picked),
                                );
                            else onChange([...value, picked]);
                            if (!multiple) close();
                        }}
                    />
                )}
            </Dropdown>
            {removable && (
                <button
                    type="button"
                    aria-label={`Remove ${label} filter`}
                    title={`Remove ${label} filter`}
                    className="polli-control polli:absolute polli:inset-y-0 polli:right-0 polli:flex polli:w-8 polli:cursor-pointer polli:items-center polli:justify-center polli:rounded-full polli:text-theme-text-muted polli:transition-colors polli:hover:bg-theme-text-muted/25 polli:hover:text-theme-text-strong"
                    onClick={(event) => {
                        // This button goes away; keep the keyboard's place.
                        event.currentTarget.parentElement
                            ?.querySelector("button")
                            ?.focus();
                        onChange([]);
                    }}
                >
                    <XIcon className="polli:size-3.5" />
                </button>
            )}
        </span>
    );
}
