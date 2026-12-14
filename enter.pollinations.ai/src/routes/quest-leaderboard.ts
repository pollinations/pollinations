import { getLogger } from "@logtape/logtape";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import { rewards as rewardsTable } from "@shared/db/better-auth.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import { and, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import { TOP_UP_QUEST_IDS } from "../services/quests/groups/account-setup.ts";
import { POLLINATIONS_AI_GITHUB_ID } from "../services/quests/groups/referrals.ts";
import {
    fetchTinybirdRows,
    requireTinybirdReadToken,
} from "../services/tinybird.ts";

const SUPPORTER_QUEST_IDS = new Set<string>(TOP_UP_QUEST_IDS);

const LEADERBOARD_CACHE_KEY = "quests:leaderboard:v1";
const STANDINGS_CACHE_KEY = "quests:standings:v2";
const LEADERBOARD_LIMIT = 50;
// The last claim copied to Tinybird, as JSON {claimedAt (seconds), id}.
const REWARD_COPY_CURSOR_KEY = "quests:reward-copy:v3";
// A claim's time is set just before its write commits; the copy leaves the
// latest minute to the next run so it never steps past a claim still saving.
const REWARD_COPY_SETTLE_MS = 60_000;
// 10 pages a run, paused so a full recopy never fills D1's 10-second
// resource window: a recopy of every claim finishes within a few runs.
const REWARD_COPY_PAGE_ROWS = 5_000;
const REWARD_COPY_MAX_PAGES = 10;
const REWARD_COPY_PAGE_PAUSE_MS = 5_000;
const REWARD_COPY_TIMEOUT_MS = 30_000;
const REWARD_COPY_MAX_RESPONSE_BYTES = 64 * 1024;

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
            "Returns public aggregate totals and top contributors for claimed quest rewards.",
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

// Both boards count every claimed reward, by claim time. The cron copies new
// claims to Tinybird, then publishes both boards from Tinybird's totals. Until
// a refresh succeeds, visitors keep the last boards. Tinybird's user list
// syncs every 4 hours, so a new player can take that long to appear.
export async function refreshQuestBoards(
    env: CloudflareBindings,
    pagePauseMs = REWARD_COPY_PAGE_PAUSE_MS,
    now = new Date(),
): Promise<void> {
    try {
        // Publish only once Tinybird has every claim, never partial boards.
        if (!(await copyRewardsToTinybird(env, pagePauseMs, now))) return;
        const boards = await fetchQuestBoards(env, now);
        await Promise.all([
            env.KV.put(
                LEADERBOARD_CACHE_KEY,
                JSON.stringify(boards.leaderboard),
            ),
            env.KV.put(STANDINGS_CACHE_KEY, JSON.stringify(boards.standings)),
        ]);
    } catch (error) {
        log.error("QUEST_BOARDS_REFRESH_FAILED: {error}", { error });
    }
}

// Send claimed rewards in (claimed_at, id) order, in pages Tinybird confirms
// before the cursor moves; a resent reward replaces its copy. A claim is set
// once and never undone, so each reward is sent once its claim has settled.
// Returns true once every settled claim is in Tinybird.
export async function copyRewardsToTinybird(
    env: CloudflareBindings,
    pagePauseMs: number,
    now: Date,
    pageRows = REWARD_COPY_PAGE_ROWS,
): Promise<boolean> {
    const db = drizzle(env.DB);
    const settled = new Date(now.getTime() - REWARD_COPY_SETTLE_MS);
    let after: { claimedAt: number; id: string } = (await env.KV.get(
        REWARD_COPY_CURSOR_KEY,
        "json",
    )) ?? { claimedAt: 0, id: "" };
    for (let page = 0; page < REWARD_COPY_MAX_PAGES; page++) {
        if (page > 0 && pagePauseMs > 0) await scheduler.wait(pagePauseMs);
        const rows = await db
            .select({
                id: rewardsTable.id,
                userId: rewardsTable.userId,
                questId: rewardsTable.questId,
                pollenAmount: rewardsTable.pollenAmount,
                earnedAt: rewardsTable.earnedAt,
                claimedAt: sql<number>`${rewardsTable.claimedAt}`,
            })
            .from(rewardsTable)
            .where(
                and(
                    sql`(${rewardsTable.claimedAt}, ${rewardsTable.id}) > (${after.claimedAt}, ${after.id})`,
                    lte(rewardsTable.claimedAt, settled),
                ),
            )
            .orderBy(rewardsTable.claimedAt, rewardsTable.id)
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
                        claimed_at: tinybirdDateTime(
                            new Date(row.claimedAt * 1000),
                        ),
                    }),
                )
                .join("\n"),
            redirect: "manual",
            signal: AbortSignal.timeout(REWARD_COPY_TIMEOUT_MS),
        });
        let result: {
            successful_rows?: number;
            quarantined_rows?: number;
        } | null = null;
        try {
            if (response.status >= 300 && response.status < 400) {
                throw new Error(
                    `Tinybird reward ingest returned unexpected redirect (${response.status})`,
                );
            }
            if (response.ok) {
                const text = await readResponseText(
                    response,
                    REWARD_COPY_MAX_RESPONSE_BYTES,
                    () =>
                        new Error(
                            "Tinybird reward ingest response exceeded 64 KiB",
                        ),
                );
                result = JSON.parse(text) as {
                    successful_rows?: number;
                    quarantined_rows?: number;
                };
            }
        } finally {
            await response.body?.cancel().catch(() => {});
        }
        if (
            result?.successful_rows !== rows.length ||
            result.quarantined_rows !== 0
        ) {
            throw new Error(
                `Tinybird took ${result?.successful_rows ?? 0}/${rows.length} rewards (HTTP ${response.status}, ${result?.quarantined_rows ?? "?"} quarantined)`,
            );
        }

        const last = rows[rows.length - 1];
        after = { claimedAt: last.claimedAt, id: last.id };
        await env.KV.put(REWARD_COPY_CURSOR_KEY, JSON.stringify(after));
        if (rows.length < pageRows) return true;
    }
    return false;
}

// Admins and the pollinations-ai GitHub user (which also receives internal
// automation credit) don't compete; the query takes these IDs and the top-up
// quests so the rules stay defined here.
async function fetchQuestBoards(
    env: CloudflareBindings,
    now: Date,
): Promise<QuestBoards> {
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
            excluded_github_id: String(POLLINATIONS_AI_GITHUB_ID),
            supporter_quest_ids: [...SUPPORTER_QUEST_IDS].join(","),
        },
    );
    return rankQuestBoards(
        rows.map((row) => ({ ...row, supporter: row.supporter === 1 })),
        now,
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

// One login's claimed totals. quests: distinct quests claimed; pollen: all
// claimed credit (all-time board). monthly and yesterday: credit claimed this
// month, and the part claimed before today (monthly race).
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

function rankQuestBoards(rows: QuestBoardRow[], now: Date): QuestBoards {
    const { period } = questBoardCutoffs(now);
    const contributors = rows
        .filter((row) => row.pollen > 0)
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
