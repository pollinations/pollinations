import {
    ClockIcon,
    Input,
    PulseIcon,
    SearchIcon,
    WalletIcon,
} from "@pollinations/ui";
import type { FC } from "react";
import { SortMenu } from "../sort-menu.tsx";
import { KEY_SORT_LABELS, type KeySort } from "./key-filter-sort.ts";

export const KeyListToolbar: FC<{
    query: string;
    onQueryChange: (query: string) => void;
    sort: KeySort;
    onSortChange: (sort: KeySort) => void;
}> = ({ query, onQueryChange, sort, onSortChange }) => (
    <div className="flex items-center gap-2">
        <div className="catalog-search relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-theme-text-muted" />
            <Input
                value={query}
                placeholder="Search keys…"
                aria-label="Search keys"
                autoComplete="off"
                className="w-full pl-9"
                onChange={(event) => onQueryChange(event.currentTarget.value)}
            />
        </div>
        <SortMenu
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
