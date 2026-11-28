import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import * as schema from "@shared/db/better-auth.ts";
import { rewards as rewardsTable } from "@shared/db/better-auth.ts";
import { and, eq, gt, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import { ADMIN_USER_IDS } from "../auth.ts";
import type { Env } from "../env.ts";
import { TOP_UP_QUEST_IDS } from "../services/quests/groups/account-setup.ts";
import { BYOM_QUEST_IDS } from "../services/quests/groups/agent-usage.ts";
import { BYOP_QUEST_IDS } from "../services/quests/groups/app-growth.ts";
import { POLLINATIONS_AI_GITHUB_ID } from "../services/quests/groups/referrals.ts";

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
            "Returns public aggregate totals and top contributors for quest rewards, except BYOP app-growth and BYOM model and agent rewards.",
        responses: {
            200: {
                description: "Quest leaderboard",
                content: {
                    "application/json": {
                        schema: resolver(questLeaderboardResponseSchema),
                    },
                },
            },
            503: { description: "Waiting for a published quest snapshot" },
        },
    }),
    async (c) => {
        const cached = await c.env.KV.get<QuestLeaderboardResponse>(
            LEADERBOARD_CACHE_KEY,
            "json",
        );
        if (!cached) {
            throw new HTTPException(503, {
                message: "Quest leaderboard is refreshing.",
            });
        }
        return c.json(cached);
    },
);

export async function refreshQuestBoards(
    env: CloudflareBindings,
    slicePauseMs = LEADERBOARD_SLICE_PAUSE_MS,
    now = new Date(),
): Promise<void> {
    const { leaderboard, standings } = await buildQuestBoards(
        env,
        slicePauseMs,
        now,
    );
    await Promise.all([
        env.KV.put(LEADERBOARD_CACHE_KEY, JSON.stringify(leaderboard)),
        env.KV.put(STANDINGS_CACHE_KEY, JSON.stringify(standings)),
    ]);
}

// Build both boards in one paced pass. A visitor never runs this scan.
export async function buildQuestBoards(
    env: CloudflareBindings,
    slicePauseMs: number,
    now = new Date(),
    sliceRows = LEADERBOARD_SLICE_ROWS,
): Promise<{
    leaderboard: QuestLeaderboardResponse;
    standings: QuestStandingsRace;
}> {
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const monthStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const monthEnd = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    );
    const todayStart = new Date(day);
    const db = drizzle(env.DB);
    const githubLogin = sql<string>`lower(${schema.user.githubUsername})`;
    const rowid = sql<number>`${rewardsTable}.rowid`;
    const competing = sql<number>`case when ${LEADERBOARD_USER} then 1 else 0 end`;
    const [{ lastRowid }] = await db
        .select({ lastRowid: sql<number>`coalesce(max(${rowid}), 0)` })
        .from(rewardsTable);

    const byLogin = new Map<string, { quests: Set<string>; pollen: number }>();
    const monthlyByLogin = new Map<
        string,
        { totalPollen: number; yesterdayPollen: number }
    >();
    const supporters = new Set<string>();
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
                    isNotNull(schema.user.githubUsername),
                ),
            )
            .groupBy(githubLogin, rewardsTable.questId, competing);
        for (const row of rows) {
            if (row.questId && SUPPORTER_QUEST_IDS.has(row.questId)) {
                supporters.add(row.githubLogin);
            }
            if (!row.competing) continue;

            const monthly = monthlyByLogin.get(row.githubLogin) ?? {
                totalPollen: 0,
                yesterdayPollen: 0,
            };
            monthly.totalPollen += row.monthly;
            monthly.yesterdayPollen += row.yesterday;
            monthlyByLogin.set(row.githubLogin, monthly);

            if (row.questId === null || EXCLUDED_QUEST_IDS.has(row.questId))
                continue;
            const entry = byLogin.get(row.githubLogin) ?? {
                quests: new Set<string>(),
                pollen: 0,
            };
            entry.quests.add(row.questId);
            entry.pollen += row.pollen;
            byLogin.set(row.githubLogin, entry);
        }
    }

    const contributors = [...byLogin]
        .map(([login, entry]) => ({
            githubLogin: login,
            completedQuests: entry.quests.size,
            totalPollen: roundPollenLedgerAmount(entry.pollen),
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

    const monthlyRows = [...monthlyByLogin.entries()];
    const rankBy = (field: "totalPollen" | "yesterdayPollen") =>
        monthlyRows
            .map(([githubLogin, entry]) => ({
                githubLogin,
                totalPollen: roundPollenLedgerAmount(entry[field]),
            }))
            .filter((row) => row.totalPollen > 0)
            .sort(
                (a, b) =>
                    b.totalPollen - a.totalPollen ||
                    a.githubLogin.localeCompare(b.githubLogin),
            );
    const yesterdayRank = new Map(
        rankBy("yesterdayPollen").map((row, index) => [
            row.githubLogin,
            index + 1,
        ]),
    );
    return {
        leaderboard,
        standings: {
            day,
            month,
            endsAt: monthEnd.toISOString(),
            ranking: rankBy("totalPollen").map((row) => ({
                ...row,
                supporter: supporters.has(row.githubLogin),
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

export async function getQuestStandings(
    env: CloudflareBindings,
    viewerGithubLogin: string | null,
    now = new Date(),
): Promise<QuestStandingsResponse> {
    const day = now.toISOString().slice(0, 10);
    const snapshot = await env.KV.get<QuestStandingsRace>(
        STANDINGS_CACHE_KEY,
        "json",
    );
    if (!snapshot || snapshot.month !== day.slice(0, 7)) {
        throw new HTTPException(503, {
            message: "Quest standings are refreshing.",
        });
    }
    return sliceQuestStandings(snapshot, viewerGithubLogin, day);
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
