import { TabButton } from "@pollinations/ui";
import { WalletKindIcon } from "@pollinations/ui/wallet";

export function ModelFilterTabs({
    category,
    filters,
    activeFilter,
    questOnly,
    canUseQuest,
    onFilter,
    onToggleQuest,
}: {
    category: string;
    filters: string[];
    activeFilter: string;
    questOnly: boolean;
    canUseQuest: (filter: string) => boolean;
    onFilter: (filter: string) => void;
    onToggleQuest: () => void;
}) {
    if (filters.length < 2) return null;
    return (
        <fieldset
            aria-label={`Filter ${category} models`}
            className="sticky top-0 z-10 mb-1 flex flex-wrap gap-1 border-b border-theme-text-muted/20 bg-[linear-gradient(var(--polli-color-bg-subtle),var(--polli-color-bg-subtle)),linear-gradient(var(--polli-color-surface-opaque),var(--polli-color-surface-opaque))] pt-1 pr-px pb-2 pl-1"
        >
            {filters.map((value) => (
                <TabButton
                    key={value}
                    active={value === activeFilter}
                    title={
                        value === "Fast"
                            ? "Fastest quarter by measured response time"
                            : undefined
                    }
                    className="max-sm:px-2 max-sm:text-xs"
                    size="sm"
                    disabled={questOnly && !canUseQuest(value)}
                    onClick={() => onFilter(value)}
                >
                    {value}
                </TabButton>
            ))}
            <TabButton
                active={questOnly}
                size="sm"
                intent="green"
                ariaLabel="Quests"
                className="ml-auto size-9 shrink-0 p-0"
                title="Show models that accept Quest balance"
                disabled={!questOnly && !canUseQuest(activeFilter)}
                onClick={onToggleQuest}
            >
                <WalletKindIcon kind="tier" className="size-4" />
            </TabButton>
        </fieldset>
    );
}
