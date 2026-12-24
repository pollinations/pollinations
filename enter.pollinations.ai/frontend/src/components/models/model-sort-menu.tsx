import {
    ClockIcon,
    SortIcon,
    SortMenu,
    type SortOption,
    TrendUpIcon,
} from "@pollinations/ui";
import type { ModelSort } from "./model-search.ts";

function PriceIcon({ path, className }: { path: string; className?: string }) {
    return (
        <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className={className}
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
        >
            <path d={path} />
        </svg>
    );
}

const MODEL_SORT_OPTIONS: Partial<Record<ModelSort, SortOption>> = {
    popular: { label: "Popular", icon: TrendUpIcon },
    newest: { label: "New", icon: ClockIcon },
    "price-low": {
        label: "Low price",
        icon: (props) => (
            <PriceIcon path="M5 20v-5M12 20V10M19 20V4" {...props} />
        ),
    },
    "price-high": {
        label: "High price",
        icon: (props) => (
            <PriceIcon path="M5 20V4M12 20V10M19 20v-5" {...props} />
        ),
    },
    title: { label: "Name", icon: SortIcon },
};

export function ModelSortMenu({
    value,
    onChange,
}: {
    value: ModelSort;
    onChange: (sort: ModelSort) => void;
}) {
    return (
        <SortMenu
            label="Sort models"
            options={MODEL_SORT_OPTIONS}
            value={value}
            onChange={onChange}
        />
    );
}
