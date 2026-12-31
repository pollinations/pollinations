import {
    Chip,
    ContentHeader,
    EmptyState,
    ExternalLinkButton,
    Heading,
    LinkCard,
    SearchInput,
    Skeleton,
    SproutIcon,
    StatCard,
    Surface,
    Text,
} from "@pollinations/ui";
import { useState } from "react";
import { useQuestLeaderboard } from "../../data/community";

const QUESTS_PAGE_URL = "https://enter.pollinations.ai/quests";
const VISIBLE_CONTRIBUTORS = 8;

function formatNumber(value: number) {
    return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Global Quest totals and the top contributors, with loading and failure states. */
export function QuestLeaderboard() {
    const { data, loading } = useQuestLeaderboard();
    const [search, setSearch] = useState("");
    const query = search.trim().replace(/^@/, "").toLowerCase();
    const ranked =
        data?.leaderboard.map((entry, index) => ({
            ...entry,
            rank: index + 1,
        })) ?? [];
    const visible =
        query && ranked.length > VISIBLE_CONTRIBUTORS
            ? ranked.filter(({ githubLogin }) =>
                  githubLogin.toLowerCase().includes(query),
              )
            : ranked.slice(0, VISIBLE_CONTRIBUTORS);

    return (
        <section
            aria-busy={!data && loading ? true : undefined}
            className="flex flex-col gap-5"
        >
            <ContentHeader
                eyebrow={null}
                title="Quest leaderboard"
                subtitle="Ranked by all-time Quest credits claimed, then by Quests completed."
                action={
                    <ExternalLinkButton
                        href={QUESTS_PAGE_URL}
                        size="md"
                        intent="brand"
                    >
                        Explore Quests
                    </ExternalLinkButton>
                }
            />
            {data ? (
                <>
                    <div className="grid grid-cols-1 gap-3 min-[440px]:grid-cols-2">
                        {(
                            [
                                ["Participants", data.totals.contributors],
                                [
                                    "Quests completed",
                                    data.totals.completedQuests,
                                ],
                            ] as const
                        ).map(([label, value]) => (
                            <Surface key={label} as="div" variant="card">
                                <StatCard
                                    variant="display"
                                    label={label}
                                    value={formatNumber(value)}
                                />
                            </Surface>
                        ))}
                    </div>

                    {ranked.length > VISIBLE_CONTRIBUTORS && (
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <SearchInput
                                label="Search the Quest leaderboard by GitHub username"
                                placeholder="Search by GitHub username"
                                className="w-full sm:max-w-sm"
                                value={search}
                                onChange={setSearch}
                            />
                            <span
                                role="status"
                                className="text-sm text-theme-text-muted tabular-nums"
                            >
                                {!query
                                    ? `Showing top ${visible.length} of ${ranked.length}`
                                    : visible.length
                                      ? `${visible.length} ${visible.length === 1 ? "match" : "matches"} in the top ${ranked.length}`
                                      : `No matches in the top ${ranked.length}`}
                            </span>
                        </div>
                    )}
                    <ol className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                        {visible.map((entry) => (
                            <li key={entry.githubLogin} value={entry.rank}>
                                <LinkCard
                                    href={`https://github.com/${encodeURIComponent(entry.githubLogin)}`}
                                    showIcon={false}
                                    surfaceClassName="flex-row items-center gap-3 p-3.5 sm:p-4"
                                >
                                    {/* The top three take the amber accent: a small podium. */}
                                    <Chip
                                        intent={
                                            entry.rank <= 3
                                                ? undefined
                                                : "neutral"
                                        }
                                        size="sm"
                                        aria-label={`Rank ${entry.rank}`}
                                        className="w-8"
                                    >
                                        {entry.rank}
                                    </Chip>
                                    <img
                                        src={`https://github.com/${encodeURIComponent(entry.githubLogin)}.png?size=64`}
                                        alt=""
                                        aria-hidden="true"
                                        className="size-9 shrink-0 rounded-full bg-theme-bg-subtle"
                                        loading="lazy"
                                        decoding="async"
                                        width={36}
                                        height={36}
                                    />
                                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                        <Heading
                                            as="span"
                                            size="card"
                                            className="truncate"
                                        >
                                            @{entry.githubLogin}
                                        </Heading>
                                        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                            <Text
                                                as="span"
                                                size="xs"
                                                tone="muted"
                                                className="whitespace-nowrap"
                                            >
                                                {formatNumber(
                                                    entry.completedQuests,
                                                )}{" "}
                                                {entry.completedQuests === 1
                                                    ? "Quest"
                                                    : "Quests"}
                                            </Text>
                                            {/* Quest rewards, in the wallet's Quest green, as on the dashboard. */}
                                            <Text
                                                as="strong"
                                                size="xs"
                                                weight="bold"
                                                className="polli-wallet-text-tier inline-flex items-baseline gap-0.5 whitespace-nowrap tabular-nums"
                                            >
                                                <SproutIcon
                                                    aria-hidden="true"
                                                    className="size-3.5 self-center"
                                                />
                                                $
                                                {formatNumber(
                                                    entry.totalPollen,
                                                )}
                                                <span className="sr-only">
                                                    {" "}
                                                    in Quest credits
                                                </span>
                                            </Text>
                                        </span>
                                    </span>
                                </LinkCard>
                            </li>
                        ))}
                    </ol>
                </>
            ) : loading ? (
                // The totals and rows at their real sizes, so nothing below
                // moves when the board arrives.
                <>
                    <div className="grid grid-cols-1 gap-3 min-[440px]:grid-cols-2">
                        {[0, 1].map((i) => (
                            <Skeleton key={i} className="h-23.5 sm:h-24.5" />
                        ))}
                    </div>
                    <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                        {[...Array(VISIBLE_CONTRIBUTORS).keys()].map((i) => (
                            <Skeleton
                                key={i}
                                className="h-[70.5px] sm:h-[74.5px]"
                            />
                        ))}
                    </div>
                </>
            ) : (
                <EmptyState>
                    The Quest leaderboard couldn’t be loaded right now.
                </EmptyState>
            )}
        </section>
    );
}
