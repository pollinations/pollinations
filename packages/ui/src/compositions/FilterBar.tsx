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
};

/** Search, sort and filters above a list, in the same place on every page. */
export function FilterBar({
    search,
    sort,
    children,
    onClearFilters,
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
                </div>
            )}
        </div>
    );
}
