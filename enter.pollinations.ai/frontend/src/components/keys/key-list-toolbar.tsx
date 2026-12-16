import {
    ClockIcon,
    PulseIcon,
    SearchInput,
    SortMenu,
    WalletIcon,
} from "@pollinations/ui";
import type { FC } from "react";
import { KEY_SORT_LABELS, type KeySort } from "./key-filter-sort.ts";

export const KeyListToolbar: FC<{
    query: string;
    onQueryChange: (query: string) => void;
    sort: KeySort;
    onSortChange: (sort: KeySort) => void;
}> = ({ query, onQueryChange, sort, onSortChange }) => (
    <div className="flex items-center gap-2">
        <SearchInput
            className="min-w-0 flex-1"
            label="Search keys"
            value={query}
            onChange={onQueryChange}
        />
        <SortMenu
            compact
            label="Sort keys"
            labels={KEY_SORT_LABELS}
            value={sort}
            onChange={onSortChange}
        >
            {sort === "created" ? (
                <ClockIcon className="h-5 w-5" />
            ) : sort === "recently-used" ? (
                <PulseIcon className="h-5 w-5" />
            ) : sort === "budget" ? (
                <WalletIcon className="h-5 w-5" />
            ) : (
                <span className="text-xs font-medium whitespace-nowrap">
                    A–Z
                </span>
            )}
        </SortMenu>
    </div>
);
