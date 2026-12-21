import {
    ClockIcon,
    FilterBar,
    PulseIcon,
    SearchInput,
    SortIcon,
    SortMenu,
    type SortOption,
    WalletIcon,
} from "@pollinations/ui";
import type { FC } from "react";
import type { KeySort } from "./key-filter-sort.ts";

const KEY_SORTS: Record<KeySort, SortOption> = {
    created: { label: "New", icon: ClockIcon },
    "recently-used": { label: "Last used", icon: PulseIcon },
    budget: { label: "Budget left", icon: WalletIcon },
    name: { label: "Name", icon: SortIcon },
};

export const KeyListToolbar: FC<{
    query: string;
    onQueryChange: (query: string) => void;
    sort: KeySort;
    onSortChange: (sort: KeySort) => void;
}> = ({ query, onQueryChange, sort, onSortChange }) => (
    <FilterBar
        search={
            <SearchInput
                label="Search keys"
                value={query}
                onChange={onQueryChange}
            />
        }
        sort={
            <SortMenu
                label="Sort keys"
                options={KEY_SORTS}
                value={sort}
                onChange={onSortChange}
            />
        }
    />
);
