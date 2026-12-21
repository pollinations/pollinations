import type { ReactNode } from "react";
import { InlineLink } from "../primitives/InlineLink.tsx";

export type FilterBarProps = {
    /** A `SearchInput`. */
    search: ReactNode;
    /** A `SortMenu`, beside the search. */
    sort?: ReactNode;
    /** `FilterMenu`s, on their own row. */
    children?: ReactNode;
    /** Pass while there are filters to clear. */
    onClearFilters?: () => void;
    /** Such as how many items are left, at the end of the filter row. */
    status?: ReactNode;
};

/** Search, sort and filters above a list, in the same place on every page. */
export function FilterBar({
    search,
    sort,
    children,
    onClearFilters,
    status,
}: FilterBarProps) {
    return (
        <div className="polli:flex polli:w-full polli:flex-col polli:gap-2">
            <div className="polli:flex polli:items-center polli:gap-2">
                <div className="polli:min-w-0 polli:flex-1">{search}</div>
                {sort}
            </div>
            {children && (
                <div className="polli:flex polli:flex-wrap polli:items-center polli:gap-1.5">
                    {children}
                    {onClearFilters && (
                        <InlineLink
                            as="button"
                            type="button"
                            size="sm"
                            className="polli:px-1.5"
                            onClick={onClearFilters}
                        >
                            Clear filters
                        </InlineLink>
                    )}
                    {status && <div className="polli:ml-auto">{status}</div>}
                </div>
            )}
        </div>
    );
}
