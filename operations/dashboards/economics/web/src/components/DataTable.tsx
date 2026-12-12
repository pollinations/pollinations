import { cn, ScrollArea, Surface, Table, Tooltip } from "@pollinations/ui";
import type { ReactNode, Ref } from "react";
import { useMemo, useState } from "react";

type SortDirection = "asc" | "desc";
type SortValue = boolean | number | string | null | undefined;

export type SortColumn<Row> = {
    key: string;
    value: (row: Row) => SortValue;
};

type SortState = {
    key: string;
    direction: SortDirection;
};

type ColumnHint = {
    meaning: string;
    tables?: string;
    sources?: string;
    formula?: string;
};

export function TableScroller({
    children,
    scrollRef,
}: {
    children: ReactNode;
    scrollRef?: Ref<HTMLDivElement>;
}) {
    return (
        <section className="w-full max-w-full">
            <Surface className="overflow-hidden p-0">
                <ScrollArea
                    ref={scrollRef}
                    axis="both"
                    tabIndex={0}
                    role="region"
                    aria-label="Scrollable data table"
                    className="max-h-[70dvh] pb-3 [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-20 [&_thead]:bg-surface-opaque [&_tbody>tr>td:first-child:not([colspan])]:sticky [&_tbody>tr>td:first-child:not([colspan])]:left-0 [&_tbody>tr>td:first-child:not([colspan])]:z-10 [&_tbody>tr>td:first-child:not([colspan])]:bg-surface-opaque [&_thead>tr:first-child>th:first-child]:sticky [&_thead>tr:first-child>th:first-child]:left-0 [&_thead>tr:first-child>th:first-child]:z-30 [&_thead>tr:first-child>th:first-child]:bg-surface-opaque"
                >
                    {children}
                </ScrollArea>
            </Surface>
        </section>
    );
}

export function DataTable({
    children,
    className,
}: {
    children: ReactNode;
    className?: string;
}) {
    return (
        <Table className={cn("economics-table min-w-full", className)}>
            {children}
        </Table>
    );
}

// Column-header label with a how-is-this-computed hover. Only calculated
// columns get one — identity columns stay bare.
export function HeaderHint({
    children,
    hint,
}: {
    children: ReactNode;
    hint: string | ColumnHint;
}) {
    const content =
        typeof hint === "string" ? (
            <span className="block max-w-72">{hint}</span>
        ) : (
            <span className="block max-w-72">
                <span className="block">{hint.meaning}</span>
                {(
                    [
                        ["Tables", hint.tables],
                        ["Sources", hint.sources],
                        ["Formula", hint.formula],
                    ] as const
                )
                    .filter(([, value]) => Boolean(value))
                    .map(([label, value], index) => (
                        <span
                            key={label}
                            className={
                                index === 0
                                    ? "mt-1 block text-theme-text-soft"
                                    : "block text-theme-text-soft"
                            }
                        >
                            <span className="font-semibold">{label}</span>{" "}
                            {value}
                        </span>
                    ))}
            </span>
        );
    return (
        <Tooltip
            triggerAs="span"
            stopClickPropagation={false}
            content={content}
        >
            <span className="underline decoration-dotted decoration-theme-border underline-offset-2">
                {children}
            </span>
        </Tooltip>
    );
}

function normalizeSortValue(value: SortValue) {
    if (value === "" || value == null) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    return value;
}

function compareSortValues(
    left: SortValue,
    right: SortValue,
    direction: SortDirection,
) {
    const a = normalizeSortValue(left);
    const b = normalizeSortValue(right);

    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    const multiplier = direction === "asc" ? 1 : -1;
    if (typeof a === "number" && typeof b === "number") {
        return (a - b) * multiplier;
    }

    return (
        String(a).localeCompare(String(b), undefined, {
            numeric: true,
            sensitivity: "base",
        }) * multiplier
    );
}

export function sortRows<Row>(
    rows: readonly Row[],
    column: SortColumn<Row>,
    direction: SortDirection,
) {
    return rows
        .map((row, index) => ({ index, row }))
        .sort((left, right) => {
            const compared = compareSortValues(
                column.value(left.row),
                column.value(right.row),
                direction,
            );

            return compared || left.index - right.index;
        })
        .map(({ row }) => row);
}

export function withUniqueRowKeys<Row>(
    rows: readonly Row[],
    keyForRow: (row: Row) => string,
) {
    const counts = new Map<string, number>();
    const used = new Set<string>();
    return rows.map((row) => {
        const baseKey = keyForRow(row);
        // A caller's key can already look generated ("invoice#2"), so keep
        // bumping until the key is unused instead of trusting the counter.
        let key = baseKey;
        let count = counts.get(baseKey) ?? 0;
        while (used.has(key)) {
            count += 1;
            key = `${baseKey}#${count + 1}`;
        }
        counts.set(baseKey, count);
        used.add(key);
        return { key, row };
    });
}

export function useSortableRows<Row>(
    rows: readonly Row[],
    columns: readonly SortColumn<Row>[],
    initialSort: SortState | null = null,
) {
    const [sort, setSort] = useState<SortState | null>(initialSort);
    const columnByKey = useMemo(
        () => new Map(columns.map((column) => [column.key, column])),
        [columns],
    );
    const sortedRows = useMemo(() => {
        if (!sort) return rows;
        const column = columnByKey.get(sort.key);
        if (!column) return rows;
        return sortRows(rows, column, sort.direction);
    }, [columnByKey, rows, sort]);

    return {
        rows: sortedRows,
        headerProps(key: string) {
            const active = sort?.key === key;
            const sortDirection = active ? sort.direction : undefined;

            return {
                active,
                sortDirection,
                "aria-sort": active
                    ? sortDirection === "asc"
                        ? "ascending"
                        : "descending"
                    : "none",
                onSort: () =>
                    setSort((current) =>
                        current?.key === key
                            ? {
                                  key,
                                  direction:
                                      current.direction === "asc"
                                          ? "desc"
                                          : "asc",
                              }
                            : { key, direction: "asc" },
                    ),
            } as const;
        },
    };
}
