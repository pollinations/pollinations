import type { ComponentType, KeyboardEvent } from "react";
import { DropdownItem } from "../primitives/DropdownItem.tsx";
import { CheckIcon } from "../primitives/icons/index.tsx";

function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Home" &&
        event.key !== "End"
    ) {
        return;
    }

    const items = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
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

export type Choice = {
    value: string;
    label: string;
    icon?: ComponentType<{ className?: string }>;
    disabled?: boolean;
    checked: boolean;
};

/** The options inside a sort or filter menu, with a check on the chosen ones. */
export function ChoiceList({
    label,
    choices,
    multiple,
    onPick,
}: {
    label: string;
    choices: Choice[];
    multiple?: boolean;
    onPick: (value: string) => void;
}) {
    const hasIcons = choices.some(({ icon }) => icon);
    return (
        <div
            role="menu"
            aria-label={label}
            onKeyDown={handleKeyDown}
            className="polli:flex polli:max-h-72 polli:flex-col polli:overflow-y-auto"
        >
            {choices.map(({ value, label, icon: Icon, disabled, checked }) => (
                <DropdownItem
                    key={value}
                    type="button"
                    role={multiple ? "menuitemcheckbox" : "menuitemradio"}
                    aria-checked={checked}
                    // Not `disabled`: unticking a choice can grey it out, and
                    // the keyboard must not lose its place in the open menu.
                    aria-disabled={disabled || undefined}
                    onClick={() => {
                        if (!disabled) onPick(value);
                    }}
                    className="polli:min-h-8 polli:shrink-0 polli:rounded-md polli:px-2.5 polli:py-1.5 polli:font-normal polli:aria-disabled:cursor-not-allowed polli:aria-disabled:opacity-50 polli:aria-disabled:hover:bg-transparent polli:aria-disabled:hover:text-theme-text-base"
                >
                    {Icon ? (
                        <Icon className="polli:size-4 polli:shrink-0" />
                    ) : (
                        // Keeps the names lined up beside the others' icons.
                        hasIcons && <span className="polli:size-4" />
                    )}
                    <span className="polli:min-w-0 polli:[overflow-wrap:anywhere]">
                        {label}
                    </span>
                    <CheckIcon
                        aria-hidden="true"
                        className={`polli:ml-auto polli:size-3.5 polli:shrink-0 ${checked ? "" : "polli:invisible"}`}
                    />
                </DropdownItem>
            ))}
        </div>
    );
}
