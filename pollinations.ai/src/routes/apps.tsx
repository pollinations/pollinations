import {
    Button,
    ClockIcon,
    ContentHeader,
    cn,
    EmptyState,
    ExternalLinkButton,
    FilterBar,
    FilterMenu,
    LoadingStatus,
    matchesSearch,
    NoMatches,
    PlusIcon,
    SearchInput,
    Skeleton,
    SortMenu,
    type SortOption,
    Surface,
    TabButton,
    TrendUpIcon,
    WalletIcon,
} from "@pollinations/ui";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
    appIdentity,
    compareAppUsage,
    type DirectoryApp,
    isPollen,
    newestFirst,
    platformsOf,
    useAppDirectory,
    useWeeklyApps,
} from "../data/publicStats";
import { routeHead } from "../routeMeta";
import { SpotlightCarousel } from "../ui/apps/AppCarousel";
import { AppRow } from "../ui/apps/cards";
import { BottomScene } from "../ui/site/BottomScene";
import { HeroScene, postHeroSpacingClassName } from "../ui/site/HeroScene";
import {
    APP_CATEGORIES,
    type AppPlatform,
    type AppSearch,
    type AppSort,
    CATEGORY_LABELS,
    PLATFORM_LABELS,
    validateAppSearch,
} from "./-app-search";

export const Route = createFileRoute("/apps")({
    head: () => routeHead("/apps"),
    validateSearch: validateAppSearch,
    component: AppsPage,
});

const APP_SORT_OPTIONS: Record<AppSort, SortOption> = {
    fresh: { label: "New", icon: ClockIcon },
    buzz: { label: "Popular", icon: TrendUpIcon },
};

/** Every ranking falls back to freshness, then name for a stable final order. */
function compareApps(sort: AppSort) {
    return (a: DirectoryApp, b: DirectoryApp) => {
        if (sort === "buzz") {
            const traffic = compareAppUsage(a, b);
            if (traffic) return traffic;
        }
        return newestFirst(a, b) || a.name.localeCompare(b.name);
    };
}

function FilterAxis<T extends string>({
    ariaLabel,
    values,
    labels,
    selected,
    onClear,
    onSelect,
}: {
    ariaLabel: string;
    values: readonly T[];
    labels: Record<T, string>;
    selected: T | undefined;
    onClear: () => void;
    onSelect: (value: T) => void;
}) {
    return (
        <fieldset
            className="m-0 flex min-w-0 flex-1 flex-wrap gap-2 border-0 p-0"
            aria-label={ariaLabel}
        >
            <TabButton
                size="lg"
                active={selected === undefined}
                onClick={onClear}
            >
                All
            </TabButton>
            {values.map((value) => (
                <TabButton
                    key={value}
                    size="lg"
                    active={selected === value}
                    onClick={() => onSelect(value)}
                >
                    {labels[value]}
                </TabButton>
            ))}
        </fieldset>
    );
}

/** Within an axis it's OR; across axes it's AND. An empty axis is no constraint. */
function matchesApp(app: DirectoryApp, search: AppSearch) {
    const { q, category, platform, pollen } = search;
    if (category && category !== app.category?.toLowerCase()) return false;
    if (platform) {
        const wanted = platform.split(",");
        if (!platformsOf(app).some((own) => wanted.includes(own))) return false;
    }
    if (pollen && !isPollen(app)) return false;
    return matchesSearch(q ?? "", [
        app.name,
        app.description,
        app.github_username,
    ]);
}

function AppsPage() {
    const search = Route.useSearch();
    const { q, category, platform, pollen } = search;
    const sort = search.sort ?? "fresh";
    const navigate = useNavigate({ from: Route.fullPath });
    const { data: apps, loading, failed } = useAppDirectory();

    const { data: spotlight, loading: spotlightLoading } = useWeeklyApps();

    const filtered = useMemo(
        () =>
            apps
                .filter((app) =>
                    matchesApp(app, { q, category, platform, pollen }),
                )
                .sort(compareApps(sort)),
        [apps, category, platform, pollen, q, sort],
    );
    // Choices that would leave nothing with the other filters are disabled.
    const platformOptions = useMemo(() => {
        const available = new Set(
            apps
                .filter((app) => matchesApp(app, { q, category, pollen }))
                .flatMap(platformsOf),
        );
        const selected = platform?.split(",") ?? [];
        // The apps decide what is offered, the most common platform first.
        const counts = new Map<string, number>();
        const listed = apps.length
            ? apps.flatMap(platformsOf)
            : Object.keys(PLATFORM_LABELS); // Until the apps load.
        for (const value of listed)
            counts.set(value, (counts.get(value) ?? 0) + 1);
        for (const value of selected)
            if (!counts.has(value)) counts.set(value, 0);
        return [...counts]
            .sort(([, a], [, b]) => b - a)
            .map(([value]) => ({
                value,
                label:
                    PLATFORM_LABELS[value as AppPlatform] ??
                    value.charAt(0).toUpperCase() + value.slice(1),
                disabled: !available.has(value) && !selected.includes(value),
            }));
    }, [apps, category, platform, pollen, q]);

    // replace: true — filter changes refine one view, not a history of
    // keystrokes. resetScroll: false — the filters sit halfway down, and
    // jumping to the top on every selection made combining them unusable.
    const updateSearch = (patch: AppSearch) =>
        navigate({
            replace: true,
            resetScroll: false,
            search: (prev) => ({ ...prev, ...patch }),
        });

    // A short first page keeps the one-column phone view browseable; Show more
    // still makes the whole directory reachable without a separate paginator.
    const PAGE = 18;
    const [shown, setShown] = useState(PAGE);
    const visible = filtered.slice(0, shown);

    return (
        <>
            <HeroScene page="apps">
                <ContentHeader
                    eyebrow="Community catalog"
                    title="Apps"
                    subtitle={
                        <>
                            Explore what the community builds with Pollinations,
                            from{" "}
                            <strong>
                                creative weekend experiments to apps used at
                                scale
                            </strong>
                            .
                        </>
                    }
                    variant="page"
                />
                <div className="flex flex-col items-start gap-3">
                    <span className="font-semibold text-sm text-theme-text-strong">
                        Built something with Pollinations?
                    </span>
                    <ExternalLinkButton
                        href="https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml"
                        intent="brand"
                        size="lg"
                        icon={<PlusIcon className="size-4 shrink-0" />}
                        className="self-start"
                    >
                        List your app
                    </ExternalLinkButton>
                </div>
            </HeroScene>

            {(spotlightLoading || spotlight.length > 0) && (
                <Surface
                    as="section"
                    variant="card"
                    className={cn(
                        "overflow-hidden p-0",
                        postHeroSpacingClassName,
                    )}
                >
                    <div className="px-5 pt-5 pb-5 sm:px-6 sm:pt-6">
                        <ContentHeader
                            eyebrow="Pollinations Pay"
                            title="Most used this week"
                            subtitle="Apps ranked by requests their users paid for from their own balance."
                        />
                    </div>
                    {spotlightLoading ? (
                        <div
                            aria-hidden="true"
                            className="flex flex-col border-theme-text-strong/10 border-t"
                        >
                            <Skeleton
                                shape="media"
                                className="aspect-[16/7] sm:aspect-[18/7]"
                            />
                            {/* The real tile's copy row is 8.5rem tall. */}
                            <div className="flex h-[8.5rem] flex-col gap-2 px-5 py-4">
                                <Skeleton
                                    shape="text"
                                    className="h-6 w-48 max-w-full"
                                />
                                <Skeleton shape="text" className="h-10" />
                            </div>
                        </div>
                    ) : (
                        <SpotlightCarousel apps={spotlight} />
                    )}
                </Surface>
            )}

            <section
                className={cn(
                    "flex flex-col gap-5",
                    !spotlightLoading &&
                        spotlight.length === 0 &&
                        postHeroSpacingClassName,
                )}
            >
                <ContentHeader eyebrow="Directory" title="All apps" />

                <div className="flex flex-col items-start gap-3">
                    <FilterAxis
                        ariaLabel="Categories"
                        values={APP_CATEGORIES}
                        labels={CATEGORY_LABELS}
                        selected={category}
                        onClear={() => updateSearch({ category: undefined })}
                        onSelect={(value) => updateSearch({ category: value })}
                    />

                    <FilterBar
                        search={
                            <SearchInput
                                label="Search apps"
                                value={q ?? ""}
                                onChange={(next) =>
                                    updateSearch({ q: next || undefined })
                                }
                            />
                        }
                        sort={
                            <SortMenu
                                label="Sort apps"
                                options={APP_SORT_OPTIONS}
                                value={sort}
                                onChange={(value) =>
                                    updateSearch({
                                        sort:
                                            value === "fresh"
                                                ? undefined
                                                : value,
                                    })
                                }
                            />
                        }
                        // One live region, mounted from the start, so the first
                        // count is announced.
                        status={
                            <div
                                aria-live="polite"
                                className="text-sm tabular-nums text-theme-text-muted"
                            >
                                {loading ? (
                                    <Skeleton
                                        shape="text"
                                        className="h-5 w-20"
                                    />
                                ) : filtered.length === apps.length ? (
                                    `${apps.length} apps`
                                ) : (
                                    `${filtered.length} / ${apps.length} apps`
                                )}
                            </div>
                        }
                    >
                        <FilterMenu
                            label="Platform"
                            multiple
                            options={platformOptions}
                            value={platform?.split(",") ?? []}
                            onChange={(values) =>
                                updateSearch({
                                    platform: values.join(",") || undefined,
                                })
                            }
                        />
                        {/* The wallet marks these apps in the list too. */}
                        <TabButton
                            size="sm"
                            className="min-h-8"
                            icon={<WalletIcon />}
                            active={Boolean(pollen)}
                            ariaLabel="Only apps with Pollinations Pay"
                            title="Only apps with Pollinations Pay"
                            onClick={() =>
                                updateSearch({
                                    pollen: pollen ? undefined : true,
                                })
                            }
                        >
                            Pay
                        </TabButton>
                    </FilterBar>
                </div>

                {failed ? (
                    <EmptyState>
                        The app directory couldn’t be loaded right now.
                    </EmptyState>
                ) : loading ? (
                    <LoadingStatus>Loading apps…</LoadingStatus>
                ) : filtered.length === 0 ? (
                    <NoMatches
                        things="apps"
                        query={q ?? ""}
                        clearLabel={
                            q ? "Clear search and filters" : "Clear filters"
                        }
                        onClear={() => {
                            setShown(PAGE);
                            updateSearch({
                                q: undefined,
                                category: undefined,
                                platform: undefined,
                                pollen: undefined,
                            });
                        }}
                    />
                ) : (
                    <>
                        <div className="border-t border-transparent">
                            {visible.map((app) => (
                                <AppRow key={appIdentity(app)} app={app} />
                            ))}
                        </div>
                        {filtered.length > visible.length && (
                            <div className="flex flex-col items-center gap-2">
                                <Button
                                    intent="neutral"
                                    size="lg"
                                    onClick={() => setShown((n) => n + PAGE)}
                                >
                                    Show more
                                </Button>
                                <p className="text-sm text-theme-text-muted">
                                    {visible.length} of {filtered.length}
                                </p>
                            </div>
                        )}
                    </>
                )}
            </section>
            <BottomScene page="apps" />
        </>
    );
}
