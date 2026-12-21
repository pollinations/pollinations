import { Button } from "../primitives/Button.tsx";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { Dropdown } from "../primitives/Dropdown.tsx";
import { ChoiceList } from "./ChoiceList.tsx";

export type FilterOption = {
    value: string;
    label: string;
    /** Nothing would match it with the other filters in place. */
    disabled?: boolean;
};

export type FilterMenuProps = {
    label: string;
    options: FilterOption[];
    /** The chosen values; empty means the filter is off. */
    value: readonly string[];
    onChange: (value: string[]) => void;
    /** Several values can be on together. */
    multiple?: boolean;
    /** One value is always chosen, so there is no "All". */
    required?: boolean;
};

const ALL = "";

/** One filter of a list: the button names it and shows what is chosen. */
export function FilterMenu({
    label,
    options,
    value,
    onChange,
    multiple,
    required,
}: FilterMenuProps) {
    const chosen =
        value.length > 1
            ? String(value.length)
            : options.find((option) => option.value === value[0])?.label;
    return (
        <Dropdown
            className="polli:mt-1.5 polli:min-w-40 polli:max-w-72 polli:p-1"
            trigger={(open) => (
                <Button
                    type="button"
                    size="sm"
                    intent="neutral"
                    aria-label={
                        chosen
                            ? `Filter by ${label}: ${chosen}`
                            : `Filter by ${label}`
                    }
                    className="polli:min-h-8 polli:gap-1.5"
                >
                    {chosen ? (
                        <span className="polli:font-normal">
                            {label}:{" "}
                            <span className="polli:font-semibold polli:text-theme-text-strong">
                                {chosen}
                            </span>
                        </span>
                    ) : (
                        <span className="polli:font-normal">{label}</span>
                    )}
                    <ChevronIcon expanded={open} />
                </Button>
            )}
        >
            {(close) => (
                <ChoiceList
                    label={label}
                    multiple={multiple}
                    choices={[
                        ...(required ? [] : [{ value: ALL, label: "All" }]),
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
                            onChange(value.filter((item) => item !== picked));
                        else onChange([...value, picked]);
                        if (!multiple || picked === ALL) close();
                    }}
                />
            )}
        </Dropdown>
    );
}
