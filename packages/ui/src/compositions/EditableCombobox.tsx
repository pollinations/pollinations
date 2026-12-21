import { createListCollection } from "@ark-ui/react/collection";
import { Combobox } from "@ark-ui/react/combobox";
import {
    type ComponentPropsWithoutRef,
    type ReactNode,
    useEffect,
    useMemo,
    useRef,
} from "react";
import { cn } from "../lib/cn.ts";
import { ChevronIcon } from "../primitives/ChevronIcon.tsx";
import { IconButton } from "../primitives/IconButton.tsx";
import { Input, type InputProps } from "../primitives/Input.tsx";
import { XIcon } from "../primitives/icons/index.tsx";
import { ScrollArea } from "../primitives/ScrollArea.tsx";

export type EditableComboboxProps = Omit<InputProps, "onChange" | "value"> & {
    value: string;
    options: string[];
    onChange: (value: string) => void;
    emptyMessage?: string;
    align?: "start" | "end";
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Controlled filter inputs can keep incomplete selections open. */
    closeOnSelect?: boolean;
    /**
     * Content rendered inside the input shell before the text field. Enables
     * the wrapped shell layout and replaces the standalone chevron trigger.
     */
    startContent?: ReactNode;
    /** Use the rounded search treatment for catalog filters. */
    search?: boolean;
    /** Optional class for the suggestions panel. */
    contentClassName?: string;
};

export type EditableComboboxTokenProps = Omit<
    ComponentPropsWithoutRef<"button">,
    "children" | "type"
> & {
    label: string;
    value: string;
    highlighted?: boolean;
    compact?: boolean;
    onRemove?: () => void;
};

/** Interactive filter token intended for an EditableCombobox startContent slot. */
export function EditableComboboxToken({
    label,
    value,
    highlighted = false,
    compact = false,
    onRemove,
    className,
    ...buttonProps
}: EditableComboboxTokenProps) {
    const token = (
        <button
            type="button"
            data-highlighted={highlighted ? "" : undefined}
            className={cn(
                "polli-control polli:flex polli:h-7 polli:max-w-full polli:shrink-0 polli:items-center polli:gap-1 polli:rounded polli:px-1.5 polli:text-xs polli:transition-colors polli:hover:bg-theme-fill-wash polli:data-[highlighted]:bg-theme-fill-wash",
                onRemove && "polli:min-w-0 polli:shrink polli:pr-0.5",
                className,
            )}
            {...buttonProps}
        >
            <span
                className={cn(
                    "polli:text-theme-text-muted",
                    compact && "polli:max-sm:sr-only",
                )}
            >
                {label}:
            </span>
            <span className="polli:truncate polli:text-theme-text-base">
                {value}
            </span>
            {!onRemove && (
                <ChevronIcon className="polli:h-3 polli:w-3 polli:text-theme-text-muted" />
            )}
        </button>
    );
    if (!onRemove) return token;
    return (
        <span className="polli:inline-flex polli:max-w-full polli:items-center polli:rounded-lg polli:bg-theme-bg-active">
            {token}
            <IconButton
                variant="ghost"
                className="polli:shrink-0"
                aria-label={`Remove ${label} filter: ${value}`}
                onClick={onRemove}
            >
                <XIcon className="polli:size-3.5" />
            </IconButton>
        </span>
    );
}

export function EditableCombobox({
    value,
    options,
    onChange,
    emptyMessage = "No options match.",
    align = "start",
    open,
    onOpenChange,
    closeOnSelect,
    startContent,
    search,
    contentClassName,
    className,
    disabled,
    name,
    placeholder,
    required,
    ...inputProps
}: EditableComboboxProps) {
    const visibleOptions = useMemo(() => {
        const query = value.trim().toLowerCase();
        return query === ""
            ? options
            : options.filter((option) => option.toLowerCase().includes(query));
    }, [options, value]);
    const collection = useMemo(
        () =>
            createListCollection({
                items: visibleOptions,
                itemToString: (item) => item,
                itemToValue: (item) => item,
            }),
        [visibleOptions],
    );
    const hasOptions = options.length > 0;
    const hasStartContent = Boolean(startContent);
    const inputRef = useRef<HTMLInputElement>(null);

    // Zag renders the field with defaultValue. Keep its DOM value aligned when
    // a controlled value projects an input event back to the same string.
    useEffect(() => {
        if (inputRef.current && inputRef.current.value !== value) {
            inputRef.current.value = value;
        }
    });

    return (
        <Combobox.Root
            collection={collection}
            inputValue={value}
            value={[]}
            allowCustomValue
            openOnClick={hasOptions}
            openOnChange={() => hasOptions}
            open={open}
            closeOnSelect={closeOnSelect}
            disabled={disabled}
            name={name}
            required={required}
            positioning={{
                placement: align === "end" ? "bottom-end" : "bottom-start",
                sameWidth: true,
                strategy: "fixed",
            }}
            onInputValueChange={(details) => onChange(details.inputValue)}
            onOpenChange={(details) => onOpenChange?.(details.open)}
        >
            <Combobox.Control
                className={cn(
                    "polli:relative polli:w-full",
                    hasStartContent &&
                        "polli-input-shell polli:flex polli:min-h-10 polli:flex-wrap polli:items-center polli:gap-2 polli:border polli:rounded-lg polli:px-2 polli:py-1",
                    search && hasStartContent && "polli-search polli:px-3",
                )}
            >
                {startContent}
                <Combobox.Input asChild>
                    <Input
                        ref={inputRef}
                        {...inputProps}
                        name={name}
                        placeholder={placeholder}
                        className={cn(
                            hasStartContent
                                ? "polli:min-w-28 polli:flex-1 polli:px-1 polli:py-1"
                                : "polli:w-full polli:pr-10",
                            search && !hasStartContent && "polli-search",
                            className,
                        )}
                    />
                </Combobox.Input>
                {hasOptions && !hasStartContent && (
                    <Combobox.Trigger
                        aria-label="Show options"
                        className="polli-control polli:absolute polli:right-0 polli:top-0 polli:flex polli:h-full polli:w-10 polli:cursor-pointer polli:items-center polli:justify-center polli:rounded-r-lg polli:text-theme-text-muted polli:hover:text-theme-text-strong"
                    >
                        <Combobox.Context>
                            {(context) => (
                                <ChevronIcon
                                    expanded={context.open}
                                    className="polli:h-4 polli:w-4 polli:transition-transform"
                                />
                            )}
                        </Combobox.Context>
                    </Combobox.Trigger>
                )}
            </Combobox.Control>
            <Combobox.Positioner>
                <Combobox.Content
                    className={cn(
                        "polli:z-[120] polli:overflow-hidden polli:rounded-lg polli:bg-surface-menu polli:p-1 polli:shadow-lg polli:focus:outline-none",
                        contentClassName,
                    )}
                >
                    <ScrollArea className="polli:max-h-64">
                        <Combobox.List className="polli:flex polli:flex-col">
                            {visibleOptions.map((option) => (
                                <Combobox.Item
                                    key={option}
                                    item={option}
                                    className={cn(
                                        "polli-control polli:flex polli:w-full polli:cursor-pointer polli:items-center polli:rounded-lg polli:bg-transparent polli:px-3 polli:py-2 polli:text-left polli:text-sm polli:font-medium polli:text-theme-text-base polli:transition-colors polli:hover:bg-theme-fill-wash polli:data-[highlighted]:bg-theme-fill-wash",
                                        value === option &&
                                            "polli:bg-theme-fill polli:text-theme-on-fill polli:hover:bg-theme-fill polli:data-[highlighted]:bg-theme-fill",
                                    )}
                                >
                                    <Combobox.ItemText className="polli:truncate polli:font-mono">
                                        {option}
                                    </Combobox.ItemText>
                                </Combobox.Item>
                            ))}
                            {visibleOptions.length === 0 && (
                                <Combobox.Empty className="polli:m-0 polli:px-2 polli:py-2 polli:text-sm polli:text-theme-text-soft">
                                    {emptyMessage}
                                </Combobox.Empty>
                            )}
                        </Combobox.List>
                    </ScrollArea>
                </Combobox.Content>
            </Combobox.Positioner>
        </Combobox.Root>
    );
}
