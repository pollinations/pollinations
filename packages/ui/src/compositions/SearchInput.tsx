import { useRef } from "react";
import { cn } from "../lib/cn.ts";
import { Input } from "../primitives/Input.tsx";
import { SearchIcon, XIcon } from "../primitives/icons/index.tsx";

export type SearchInputProps = {
    label: string;
    placeholder?: string;
    value: string;
    onChange: (value: string) => void;
    trimOnBlur?: boolean;
    maxLength?: number;
    onBlur?: () => void;
    className?: string;
};

export function SearchInput({
    label,
    placeholder = `${label}…`,
    value,
    onChange,
    trimOnBlur,
    maxLength,
    onBlur,
    className,
}: SearchInputProps) {
    const inputRef = useRef<HTMLInputElement>(null);
    return (
        <div className={cn("polli:relative", className)}>
            <SearchIcon
                aria-hidden="true"
                className="polli:pointer-events-none polli:absolute polli:left-4 polli:top-1/2 polli:z-10 polli:size-4 polli:-translate-y-1/2 polli:text-theme-text-muted"
            />
            <Input
                ref={inputRef}
                value={value}
                placeholder={placeholder}
                aria-label={label}
                autoComplete="off"
                maxLength={maxLength}
                className="polli-search polli:w-full polli:pl-10 polli:pr-10"
                onChange={(event) => onChange(event.currentTarget.value)}
                onBlur={() => {
                    if (trimOnBlur && value !== value.trim())
                        onChange(value.trim());
                    onBlur?.();
                }}
            />
            {value && (
                <button
                    type="button"
                    aria-label="Clear search"
                    className="polli-control polli:absolute polli:right-1.5 polli:top-1/2 polli:z-10 polli:flex polli:size-7 polli:-translate-y-1/2 polli:cursor-pointer polli:items-center polli:justify-center polli:rounded polli:text-theme-text-muted polli:transition-colors polli:hover:bg-theme-text-muted/12 polli:hover:text-theme-text-strong"
                    // Pressing the button must not blur the field first.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                        onChange("");
                        inputRef.current?.focus();
                    }}
                >
                    <XIcon className="polli:size-4" />
                </button>
            )}
        </div>
    );
}
