import { useRef } from "react";
import { cn } from "../lib/cn.ts";
import { Input } from "../primitives/Input.tsx";
import { SearchIcon } from "../primitives/icons/index.tsx";
import { SearchClearButton } from "./SearchClearButton.tsx";

export type SearchInputProps = {
    label: string;
    placeholder?: string;
    value: string;
    onChange: (value: string) => void;
    trimOnBlur?: boolean;
    onBlur?: () => void;
    className?: string;
};

export function SearchInput({
    label,
    placeholder = `${label}…`,
    value,
    onChange,
    trimOnBlur,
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
                className="polli-search polli:w-full polli:pl-10 polli:pr-10"
                onChange={(event) => onChange(event.currentTarget.value)}
                onBlur={() => {
                    if (trimOnBlur && value !== value.trim())
                        onChange(value.trim());
                    onBlur?.();
                }}
            />
            {value && (
                <SearchClearButton
                    inputRef={inputRef}
                    onClear={() => onChange("")}
                    className="polli:absolute polli:right-1.5 polli:top-1/2 polli:z-10 polli:-translate-y-1/2"
                />
            )}
        </div>
    );
}
