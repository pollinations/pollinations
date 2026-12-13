import { Input, SearchIcon } from "@pollinations/ui";

export function CatalogSearchInput({
    label,
    value,
    onChange,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
}) {
    return (
        <div className="catalog-search relative min-w-[min(100%,16rem)] flex-1">
            <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-theme-text-muted"
            />
            <Input
                value={value}
                placeholder={`${label}…`}
                aria-label={label}
                autoComplete="off"
                className="w-full pl-9"
                onChange={(event) => onChange(event.currentTarget.value)}
                onBlur={() => {
                    if (value !== value.trim()) onChange(value.trim());
                }}
            />
        </div>
    );
}
