import type { ReactNode } from "react";

export type FilterBarProps = {
    /** A `SearchInput`. */
    search: ReactNode;
    /** A `SortMenu`, beside the search. */
    sort?: ReactNode;
    /** `FilterMenu`s, on their own row. */
    children?: ReactNode;
    /** Such as how many items are left, at the end of the filter row. */
    status?: ReactNode;
};

/** Search, sort and filters above a list, in the same place on every page. */
export function FilterBar({ search, sort, children, status }: FilterBarProps) {
    return (
        <div className="polli:flex polli:w-full polli:flex-col polli:gap-2">
            <div className="polli:flex polli:items-center polli:gap-2">
                <div className="polli:min-w-0 polli:flex-1">{search}</div>
                {sort}
            </div>
            {children && (
                <div className="polli:flex polli:flex-wrap polli:items-center polli:gap-1.5">
                    {children}
                    {status && <div className="polli:ml-auto">{status}</div>}
                </div>
            )}
        </div>
    );
}
