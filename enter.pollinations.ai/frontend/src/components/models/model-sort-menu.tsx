import {
    AccountIcon,
    ClockIcon,
    SortMenu,
    TrendUpIcon,
} from "@pollinations/ui";
import type { ModelSort } from "./model-search.ts";

const MODEL_SORT_LABELS = {
    popular: "Most popular",
    newest: "Newest",
    "price-low": "Price: low to high",
    "price-high": "Price: high to low",
    title: "Name: A–Z",
};

export function ModelSortMenu({
    value: sort,
    onChange,
}: {
    value: ModelSort;
    onChange: (sort: ModelSort) => void;
}) {
    return (
        <SortMenu
            compact
            label="Sort models"
            labels={MODEL_SORT_LABELS}
            value={sort}
            onChange={onChange}
        >
            {sort === "popular" ? (
                <TrendUpIcon className="h-5 w-5" />
            ) : sort === "newest" ? (
                <ClockIcon className="h-5 w-5" />
            ) : sort === "price-low" || sort === "price-high" ? (
                <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-5 w-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                >
                    <path
                        d={
                            sort === "price-low"
                                ? "M5 20v-5M12 20V10M19 20V4"
                                : "M5 20V4M12 20V10M19 20v-5"
                        }
                    />
                </svg>
            ) : (
                <>
                    {sort.startsWith("publisher") && (
                        <AccountIcon className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="text-xs font-medium whitespace-nowrap">
                        {sort.endsWith("-desc") ? "Z–A" : "A–Z"}
                    </span>
                </>
            )}
        </SortMenu>
    );
}
