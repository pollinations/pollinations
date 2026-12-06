import { getLogger } from "@logtape/logtape";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import * as schema from "@shared/db/better-auth.ts";
import { rewards as rewardsTable } from "@shared/db/better-auth.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { and, eq, gt, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { ADMIN_USER_IDS } from "../auth.ts";
import type { Env } from "../env.ts";
import { TOP_UP_QUEST_IDS } from "../services/quests/groups/account-setup.ts";
import { BYOM_QUEST_IDS } from "../services/quests/groups/agent-usage.ts";
import { BYOP_QUEST_IDS } from "../services/quests/groups/app-growth.ts";
import { POLLINATIONS_AI_GITHUB_ID } from "../services/quests/groups/referrals.ts";
import {
    fetchTinybirdRows,
    requireTinybirdReadToken,
} from "../services/tinybird.ts";

// Every quest reward counts except the BYOP app-growth and BYOM model/agent
// rewards, which pay for other people using what you built.
const EXCLUDED_QUEST_IDS = new Set<string>([
    ...BYOP_QUEST_IDS,
    ...BYOM_QUEST_IDS,
]);
const SUPPORTER_QUEST_IDS = new Set<string>(TOP_UP_QUEST_IDS);

// Admins and the pollinations-ai GitHub user don't compete.
const LEADERBOARD_USER = and(
    notInArray(schema.user.id, ADMIN_USER_IDS),
    sql`coalesce(${schema.user.role}, '') not like '%admin%'`,
    sql`coalesce(${schema.user.githubId}, 0) != ${POLLINATIONS_AI_GITHUB_ID}`,
);

const LEADERBOARD_CACHE_KEY = "quests:leaderboard:v1";
const STANDINGS_CACHE_KEY = "quests:standings:v2";
const LEADERBOARD_LIMIT = 50;
// A rebuild reads every counted reward. Read in one go (141k rewards, 4.7s),
// it used up D1's 10-second resource window and failed other requests. The
// cron reads small rowid slices with a pause between them instead.
const LEADERBOARD_SLICE_ROWS = 5_000;
const LEADERBOARD_SLICE_PAUSE_MS = 5_000;
// Rewards copied to Tinybird so far, as the last copied earned_at (seconds).
const REWARD_COPY_CURSOR_KEY = "quests:reward-copy:v1";
const REWARD_COPY_OVERLAP_SECONDS = 600;
// 10 pages a run: the first copy of all rewards finishes within a few runs.
const REWARD_COPY_PAGE_ROWS = 5_000;
const REWARD_COPY_MAX_PAGES = 10;

const log = getLogger(["enter", "quest-boards"]);

const leaderboardEntrySchema = z.object({
    githubLogin: z.string(),
    completedQuests: z.number().int().nonnegative(),
    totalPollen: z.number().nonnegative(),
});

const questLeaderboardResponseSchema = z.object({
    leaderboard: z.array(leaderboardEntrySchema),
    totals: z.object({
        contributors: z.number().int().nonnegative(),
        completedQuests: z.number().int().nonnegative(),
        totalPollen: z.number().nonnegative(),
    }),
});

export type QuestLeaderboardResponse = z.infer<
    typeof questLeaderboardResponseSchema
>;

export const questLeaderboardRoutes = new Hono<Env>().get(
    "/leaderboard",
    describeRoute({
        tags: ["✨ Quests"],
        summary: "Get Quest Leaderboard",
        security: [],
        description:
            "Returns public aggregate totals and top contributors for quest rewards, excluding rewards for app growth and usage of published models and agents.",
        responses: {
            200: {
                description: "Quest leaderboard",
                content: {
                    "application/json": {
                        schema: resolver(questLeaderboardResponseSchema),
                    },
                },
            },
        },
    }),
    async (c) => {
        const cached = await c.env.KV.get<QuestLeaderboardResponse>(
            LEADERBOARD_CACHE_KEY,
            "json",
        );
        return c.json(
            cached ?? {
                leaderboard: [],
                totals: { contributors: 0, completedQuests: 0, totalPollen: 0 },
            },
        );
    },
);

export async function refreshQuestBoards(
    env: CloudflareBindings,
    slicePauseMs = LEADERBOARD_SLICE_PAUSE_MS,
    now = new Date(),
): Promise<void> {
    // Phase 1 of moving the boards off D1: copy rewards to Tinybird and check
    // its boards against D1's. D1 keeps publishing until they match.
    const copied = await copyRewardsToTinybird(env, now, slicePauseMs).catch(
        (error) => {
            log.error("QUEST_REWARD_COPY_FAILED: {error}", { error });
            return false;
        },
    );
    const boards = await buildQuestBoards(env, slicePauseMs, now);
    await Promise.all([
        env.KV.put(LEADERBOARD_CACHE_KEY, JSON.stringify(boards.leaderboard)),
        env.KV.put(STANDINGS_CACHE_KEY, JSON.stringify(boards.standings)),
    ]);
    if (!copied) return;
    await compareTinybirdQuestBoards(env, boards, now).catch((error) =>
        log.error("QUEST_BOARDS_COMPARE_FAILED: {error}", { error }),
    );
}

// Send rewards earned since the saved cursor, oldest first, in pages Tinybird
// confirms before the cursor moves. Each run starts 10 minutes before the
// cursor, so a reward saved a little after its earned_at is still sent; a
// resent reward replaces its copy. Returns true once every reward earned up
// to `before` is in Tinybird.
export async function copyRewardsToTinybird(
    env: CloudflareBindings,
    before: Date,
    pagePauseMs: number,
    pageRows = REWARD_COPY_PAGE_ROWS,
): Promise<boolean> {
    const db = drizzle(env.DB);
    const saved = Number((await env.KV.get(REWARD_COPY_CURSOR_KEY)) ?? 0);
    let after = {
        earnedAt: Math.max(0, saved - REWARD_COPY_OVERLAP_SECONDS),
        id: "",
    };
    for (let page = 0; page < REWARD_COPY_MAX_PAGES; page++) {
        if (page > 0 && pagePauseMs > 0) await scheduler.wait(pagePauseMs);
        const rows = await db
            .select({
                id: rewardsTable.id,
                userId: rewardsTable.userId,
                questId: rewardsTable.questId,
                pollenAmount: rewardsTable.pollenAmount,
                earnedAt: rewardsTable.earnedAt,
            })
            .from(rewardsTable)
            .where(
                and(
                    sql`(${rewardsTable.earnedAt}, ${rewardsTable.id}) > (${after.earnedAt}, ${after.id})`,
                    lte(rewardsTable.earnedAt, before),
                ),
            )
            .orderBy(rewardsTable.earnedAt, rewardsTable.id)
            .limit(pageRows);
        if (rows.length === 0) return true;

        const ingestUrl = new URL(
            getTinybirdDatasourceIngestUrl(
                env.TINYBIRD_INGEST_URL,
                "quest_reward",
            ),
        );
        ingestUrl.searchParams.set("wait", "true");
        const response = await fetch(ingestUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.TINYBIRD_INGEST_TOKEN}`,
                "Content-Type": "application/x-ndjson",
            },
            body: rows
                .map((row) =>
                    JSON.stringify({
                        environment: env.ENVIRONMENT,
                        id: row.id,
                        user_id: row.userId ?? "",
                        quest_id: row.questId,
                        pollen_amount: row.pollenAmount,
                        earned_at: tinybirdDateTime(row.earnedAt),
                    }),
                )
                .join("\n"),
        });
        const result = response.ok
            ? await response.json<{
                  successful_rows?: number;
                  quarantined_rows?: number;
              }>()
            : null;
        if (
            result?.successful_rows !== rows.length ||
            result.quarantined_rows !== 0
        ) {
            throw new Error(
                `Tinybird took ${result?.successful_rows ?? 0}/${rows.length} rewards (HTTP ${response.status}, ${result?.quarantined_rows ?? "?"} quarantined)`,
            );
        }

        const last = rows[rows.length - 1];
        after = { earnedAt: last.earnedAt.getTime() / 1000, id: last.id };
        await env.KV.put(REWARD_COPY_CURSOR_KEY, String(after.earnedAt));
        if (rows.length < pageRows) return true;
    }
    return false;
}

// Rank Tinybird's rows the same way and log whether both boards match D1's.
async function compareTinybirdQuestBoards(
    env: CloudflareBindings,
    d1: QuestBoards,
    now: Date,
): Promise<void> {
    const { monthStart, todayStart } = questBoardCutoffs(now);
    const rows = await fetchTinybirdRows<
        Omit<QuestBoardRow, "supporter"> & { supporter: number }
    >(
        new URL(env.TINYBIRD_INGEST_URL).origin,
        "/v0/pipes/quest_board_rows.json",
        requireTinybirdReadToken(env),
        {
            environment: env.ENVIRONMENT,
            before: tinybirdDateTime(now),
            month_start: tinybirdDateTime(monthStart),
            today_start: tinybirdDateTime(todayStart),
            admin_user_ids: ADMIN_USER_IDS.join(","),
            excluded_github_id: String(POLLINATIONS_AI_GITHUB_ID),
            excluded_quest_ids: [...EXCLUDED_QUEST_IDS].join(","),
            supporter_quest_ids: [...SUPPORTER_QUEST_IDS].join(","),
        },
    );
    const tinybird = rankQuestBoards(
        rows.map((row) => ({ ...row, supporter: row.supporter === 1 })),
        now,
    );
    const ranking = (boards: QuestBoards) =>
        boards.standings.ranking.map((row) => JSON.stringify(row));
    const d1Ranking = ranking(d1);
    const tinybirdRanking = ranking(tinybird);
    const firstDiff = d1Ranking.findIndex(
        (row, index) => row !== tinybirdRanking[index],
    );
    log.info(
        "QUEST_BOARDS_COMPARE: leaderboardMatch={leaderboardMatch} standingsMatch={standingsMatch} d1Totals={d1Totals} tinybirdTotals={tinybirdTotals} d1Participants={d1Participants} tinybirdParticipants={tinybirdParticipants} firstDiff={firstDiff}",
        {
            leaderboardMatch:
                JSON.stringify(d1.leaderboard) ===
                JSON.stringify(tinybird.leaderboard),
            standingsMatch:
                d1Ranking.length === tinybirdRanking.length && firstDiff < 0,
            d1Totals: d1.leaderboard.totals,
            tinybirdTotals: tinybird.leaderboard.totals,
            d1Participants: d1Ranking.length,
            tinybirdParticipants: tinybirdRanking.length,
            firstDiff:
                firstDiff < 0
                    ? null
                    : {
                          rank: firstDiff + 1,
                          d1: d1Ranking[firstDiff],
                          tinybird: tinybirdRanking[firstDiff] ?? null,
                      },
        },
    );
}

// Tinybird DateTime columns take "YYYY-MM-DD HH:MM:SS" in UTC.
const tinybirdDateTime = (date: Date) =>
    date.toISOString().slice(0, 19).replace("T", " ");

function questBoardCutoffs(now: Date) {
    const period = questStandingsPeriod(now);
    return {
        period,
        monthStart: new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        ),
        todayStart: new Date(period.day),
    };
}

// One login's totals. quests and pollen: competing rewards outside the
// excluded quests (all-time board). monthly and yesterday: every competing
// reward this month, and the part earned before today (monthly race).
type QuestBoardRow = {
    githubLogin: string;
    quests: number;
    pollen: number;
    monthly: number;
    yesterday: number;
    supporter: boolean;
};

type QuestBoards = {
    leaderboard: QuestLeaderboardResponse;
    standings: QuestStandingsRace;
};

// Build both boards from D1 in one paced pass, counting rewards earned up to
// `now`. A visitor never runs this scan.
export async function buildQuestBoards(
    env: CloudflareBindings,
    slicePauseMs: number,
    now = new Date(),
    sliceRows = LEADERBOARD_SLICE_ROWS,
): Promise<QuestBoards> {
    const { monthStart, todayStart } = questBoardCutoffs(now);
    const db = drizzle(env.DB);
    const githubLogin = sql<string>`lower(${schema.user.githubUsername})`;
    const rowid = sql<number>`${rewardsTable}.rowid`;
    const competing = sql<number>`case when ${LEADERBOARD_USER} then 1 else 0 end`;
    const [{ lastRowid }] = await db
        .select({ lastRowid: sql<number>`coalesce(max(${rowid}), 0)` })
        .from(rewardsTable);

    const byLogin = new Map<
        string,
        Omit<QuestBoardRow, "quests"> & { quests: Set<string> }
    >();
    for (let from = 0; from < lastRowid; from += sliceRows) {
        if (from > 0 && slicePauseMs > 0) await scheduler.wait(slicePauseMs);
        const rows = await db
            .select({
                githubLogin,
                competing,
                questId: rewardsTable.questId,
                pollen: sql<number>`sum(${rewardsTable.pollenAmount})`.mapWith(
                    Number,
                ),
                monthly:
                    sql<number>`sum(case when ${rewardsTable.earnedAt} >= ${sql.param(monthStart, rewardsTable.earnedAt)} then ${rewardsTable.pollenAmount} else 0 end)`.mapWith(
                        Number,
                    ),
                yesterday:
                    sql<number>`sum(case when ${rewardsTable.earnedAt} >= ${sql.param(monthStart, rewardsTable.earnedAt)} and ${rewardsTable.earnedAt} < ${sql.param(todayStart, rewardsTable.earnedAt)} then ${rewardsTable.pollenAmount} else 0 end)`.mapWith(
                        Number,
                    ),
            })
            .from(rewardsTable)
            .innerJoin(schema.user, eq(rewardsTable.userId, schema.user.id))
            .where(
                and(
                    gt(rowid, from),
                    lte(rowid, from + sliceRows),
                    lte(rewardsTable.earnedAt, now),
                    isNotNull(schema.user.githubUsername),
                ),
            )
            .groupBy(githubLogin, rewardsTable.questId, competing);
        for (const row of rows) {
            const entry = byLogin.get(row.githubLogin) ?? {
                githubLogin: row.githubLogin,
                quests: new Set<string>(),
                pollen: 0,
                monthly: 0,
                yesterday: 0,
                supporter: false,
            };
            byLogin.set(row.githubLogin, entry);
            if (row.questId && SUPPORTER_QUEST_IDS.has(row.questId)) {
                entry.supporter = true;
            }
            if (!row.competing) continue;
            entry.monthly += row.monthly;
            entry.yesterday += row.yesterday;
            if (row.questId === null || EXCLUDED_QUEST_IDS.has(row.questId))
                continue;
            entry.quests.add(row.questId);
            entry.pollen += row.pollen;
        }
    }
    return rankQuestBoards(
        [...byLogin.values()].map((entry) => ({
            ...entry,
            quests: entry.quests.size,
        })),
        now,
    );
}

function rankQuestBoards(rows: QuestBoardRow[], now: Date): QuestBoards {
    const { period } = questBoardCutoffs(now);
    const contributors = rows
        .filter((row) => row.quests > 0)
        .map((row) => ({
            githubLogin: row.githubLogin,
            completedQuests: row.quests,
            totalPollen: roundPollenLedgerAmount(row.pollen),
        }))
        .sort(
            (a, b) =>
                b.totalPollen - a.totalPollen ||
                b.completedQuests - a.completedQuests ||
                a.githubLogin.localeCompare(b.githubLogin),
        );

    const leaderboard = {
        leaderboard: contributors.slice(0, LEADERBOARD_LIMIT),
        totals: {
            contributors: contributors.length,
            completedQuests: contributors.reduce(
                (sum, entry) => sum + entry.completedQuests,
                0,
            ),
            totalPollen: roundPollenLedgerAmount(
                contributors.reduce((sum, entry) => sum + entry.totalPollen, 0),
            ),
        },
    };

    const rankBy = (field: "monthly" | "yesterday") =>
        rows
            .map((row) => ({
                githubLogin: row.githubLogin,
                totalPollen: roundPollenLedgerAmount(row[field]),
                supporter: row.supporter,
            }))
            .filter((row) => row.totalPollen > 0)
            .sort(
                (a, b) =>
                    b.totalPollen - a.totalPollen ||
                    a.githubLogin.localeCompare(b.githubLogin),
            );
    const yesterdayRank = new Map(
        rankBy("yesterday").map((row, index) => [row.githubLogin, index + 1]),
    );
    return {
        leaderboard,
        standings: {
            ...period,
            ranking: rankBy("monthly").map((row) => ({
                ...row,
                yesterdayRank: yesterdayRank.get(row.githubLogin) ?? null,
            })),
        },
    };
}

const STANDINGS_PODIUM = 3;
const STANDINGS_ABOVE = 2;
const STANDINGS_BELOW = 1;

export const questStandingRowSchema = z.object({
    rank: z.number().int().positive(),
    githubLogin: z.string(),
    totalPollen: z.number().nonnegative(),
    supporter: z.boolean(),
    // Places gained (+) or lost (-) since the start of today (UTC); null when
    // the row was not on the board yet.
    movement: z.number().int().nullable(),
});

export const questStandingsResponseSchema = z.object({
    month: z.string(),
    endsAt: z.string(),
    participants: z.number().int().nonnegative(),
    rows: z.array(questStandingRowSchema),
    you: z
        .object({
            githubLogin: z.string(),
            rank: z.number().int().positive().nullable(),
            totalPollen: z.number().nonnegative(),
        })
        .nullable(),
});

export type QuestStandingsResponse = z.infer<
    typeof questStandingsResponseSchema
>;

type QuestStandingsRace = {
    day: string;
    month: string;
    endsAt: string;
    // Every ranked login, best first.
    ranking: {
        githubLogin: string;
        totalPollen: number;
        supporter: boolean;
        yesterdayRank: number | null;
    }[];
};

function questStandingsPeriod(now: Date) {
    const day = now.toISOString().slice(0, 10);
    return {
        day,
        month: day.slice(0, 7),
        endsAt: new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
        ).toISOString(),
    };
}

export async function getQuestStandings(
    env: CloudflareBindings,
    viewerGithubLogin: string | null,
    now = new Date(),
): Promise<QuestStandingsResponse> {
    const period = questStandingsPeriod(now);
    const snapshot = await env.KV.get<QuestStandingsRace>(
        STANDINGS_CACHE_KEY,
        "json",
    );
    const race =
        snapshot?.month === period.month
            ? snapshot
            : { ...period, ranking: [] };
    return sliceQuestStandings(race, viewerGithubLogin, period.day);
}

function sliceQuestStandings(
    { month, endsAt, ranking, day }: QuestStandingsRace,
    viewerGithubLogin: string | null,
    today: string,
): QuestStandingsResponse {
    const viewer = viewerGithubLogin?.toLowerCase() ?? null;
    const viewerIndex = ranking.findIndex((row) => row.githubLogin === viewer);
    const rows = ranking
        .map(({ yesterdayRank, ...row }, index) => ({
            ...row,
            rank: index + 1,
            movement:
                today !== day || yesterdayRank === null
                    ? null
                    : yesterdayRank - index - 1,
        }))
        .filter(
            ({ rank }) =>
                rank <= STANDINGS_PODIUM ||
                (viewerIndex >= 0 &&
                    rank >= viewerIndex + 1 - STANDINGS_ABOVE &&
                    rank <= viewerIndex + 1 + STANDINGS_BELOW),
        );

    return {
        month,
        endsAt,
        participants: ranking.length,
        rows,
        you: viewer
            ? {
                  githubLogin: viewer,
                  rank: viewerIndex >= 0 ? viewerIndex + 1 : null,
                  totalPollen: ranking[viewerIndex]?.totalPollen ?? 0,
              }
            : null,
    };
}
