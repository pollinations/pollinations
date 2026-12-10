import {
    createExecutionContext,
    createScheduledController,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import * as schema from "@shared/db/better-auth.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect } from "vitest";
import type { QuestLeaderboardData } from "../../pollinations.ai/src/data/community";
import { QuestLeaderboard } from "../../pollinations.ai/src/ui/components/QuestLeaderboard";
import { QuestStandings } from "../frontend/src/components/quests/quest-standings.tsx";
import worker from "../src/index.ts";
import {
    copyRewardsToTinybird,
    getQuestStandings,
    type QuestStandingsResponse,
    refreshQuestBoards,
} from "../src/routes/quest-leaderboard.ts";
import { test } from "./fixtures.ts";

type ApiResponse = QuestLeaderboardData;

// One login's totals as the quest_board_rows pipe returns them.
const boardRow = (
    githubLogin: string,
    totals: Partial<{
        quests: number;
        pollen: number;
        monthly: number;
        yesterday: number;
        supporter: number;
    }>,
) => ({
    githubLogin,
    quests: 0,
    pollen: 0,
    monthly: 0,
    yesterday: 0,
    supporter: 0,
    ...totals,
});

test("leaderboard limits rows without truncating aggregate totals", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");
    mocks.tinybird.state.questBoardRowsResponse = [
        ...Array.from({ length: 51 }, (_, index) =>
            boardRow(`builder-${index + 1}`, {
                quests: 1,
                pollen: index + 1,
            }),
        ),
        // Float sums from Tinybird are rounded to the ledger precision.
        boardRow("decimal-builder", { quests: 2, pollen: 0.1 + 0.2 }),
        // Credit without a quest (a grant) counts too.
        boardRow("granted-builder", { pollen: 7 }),
    ];

    await refreshQuestBoards(env, 0);
    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/leaderboard",
    );
    expect(response.status).toBe(200);

    const payload = (await response.json()) as ApiResponse;
    expect(payload.leaderboard).toHaveLength(50);
    expect(payload.leaderboard[0]).toEqual({
        githubLogin: "builder-51",
        completedQuests: 1,
        totalPollen: 51,
    });
    // The grant takes a row, so builder-2 drops below the shown 50.
    expect(payload.leaderboard.at(-1)).toEqual({
        githubLogin: "builder-3",
        completedQuests: 1,
        totalPollen: 3,
    });
    // 1 + ... + 51 + 0.3 + 7 = 1333.3, past the 50 shown rows.
    expect(payload.totals).toEqual({
        contributors: 53,
        completedQuests: 53,
        totalPollen: 1333.3,
    });
});

test("visitors read both scheduled quest snapshots until the next run", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");
    const runSchedule = async () => {
        const ctx = createExecutionContext();
        await worker.scheduled(createScheduledController(), env, ctx);
        await waitOnExecutionContext(ctx);
    };
    const setPollen = (pollen: number) => {
        mocks.tinybird.state.questBoardRowsResponse = [
            boardRow("scheduled-builder", {
                quests: pollen,
                pollen,
                monthly: pollen,
            }),
        ];
    };
    const pollen = async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/quests/leaderboard",
        );
        const body = (await response.json()) as ApiResponse;
        return body.leaderboard.find(
            (row) => row.githubLogin === "scheduled-builder",
        )?.totalPollen;
    };

    const standingPollen = async () =>
        (await getQuestStandings(env, "scheduled-builder")).you?.totalPollen;

    setPollen(1);
    expect(await pollen()).toBeUndefined();
    expect(await standingPollen()).toBe(0);

    await runSchedule();
    expect(await pollen()).toBe(1);
    expect(await standingPollen()).toBe(1);

    setPollen(2);
    expect(await pollen()).toBe(1);
    expect(await standingPollen()).toBe(1);

    await runSchedule();
    expect(await pollen()).toBe(2);
    expect(await standingPollen()).toBe(2);
});

test("rendered leaderboard shows its heading and CTA while loading", () => {
    const html = renderToStaticMarkup(createElement(QuestLeaderboard));
    expect(html).toContain("Quest leaderboard");
    expect(html).toContain('href="https://enter.pollinations.ai/quests"');
    expect(html).toContain('aria-busy="true"');
});

test("monthly standings show the podium and the rows around the viewer", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const db = drizzle(env.DB, { schema });
    const viewer = await db.query.user.findFirst();
    if (!viewer?.githubUsername) throw new Error("Viewer has no GitHub login");

    // This month: rival-1..6 earn 60, 50, 40, 35, 20, 10; the viewer earns
    // 25, which ranks them 5th between rival-4 and rival-5. Rival-4 and
    // rival-5 completed a top-up quest, in any month.
    mocks.tinybird.state.questBoardRowsResponse = [
        ...[60, 50, 40, 35, 20, 10].map((monthly, index) =>
            boardRow(`rival-${index + 1}`, {
                monthly,
                supporter: index === 3 || index === 4 ? 1 : 0,
            }),
        ),
        boardRow(viewer.githubUsername.toLowerCase(), { monthly: 25 }),
        // Rewards only from earlier months stay off this month's race.
        boardRow("last-month", { quests: 1, pollen: 1_000 }),
    ];

    await refreshQuestBoards(env, 0);
    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/standings",
        { headers: { cookie: `better-auth.session_token=${sessionToken}` } },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as QuestStandingsResponse;

    expect(payload.participants).toBe(7);
    expect(payload.you).toEqual({
        githubLogin: viewer.githubUsername.toLowerCase(),
        rank: 5,
        totalPollen: 25,
    });
    // Podium (1-3) plus two above and one below the viewer (3-6); rival-6
    // in 7th is out of view. Both top-up earners are supporters.
    const login = viewer.githubUsername.toLowerCase();
    expect(
        payload.rows.map((row) => [
            row.rank,
            row.githubLogin,
            row.totalPollen,
            row.supporter,
        ]),
    ).toEqual([
        [1, "rival-1", 60, false],
        [2, "rival-2", 50, false],
        [3, "rival-3", 40, false],
        [4, "rival-4", 35, true],
        [5, login, 25, false],
        [6, "rival-5", 20, true],
    ]);

    const anonymous = await SELF.fetch(
        "http://localhost:3000/api/quests/standings",
    );
    const publicView = (await anonymous.json()) as QuestStandingsResponse;
    expect(publicView.you).toBeNull();
    expect(publicView.rows.map((row) => row.rank)).toEqual([1, 2, 3]);
});

test("concurrent visitors get empty quest boards before the first snapshot", async () => {
    const responses = await Promise.all(
        ["standings", "standings", "leaderboard"].map((board) =>
            SELF.fetch(`http://localhost:3000/api/quests/${board}`),
        ),
    );
    expect(responses.map((response) => response.status)).toEqual([
        200, 200, 200,
    ]);
    const [standings, secondStandings, leaderboard] = await Promise.all(
        responses.map((response) => response.json()),
    );
    expect(standings).toMatchObject({ participants: 0, rows: [], you: null });
    expect(secondStandings).toEqual(standings);
    expect(leaderboard).toEqual({
        leaderboard: [],
        totals: { contributors: 0, completedQuests: 0, totalPollen: 0 },
    });
});

test("rendered standings point the viewer at the quest that passes the next row", () => {
    const standings: QuestStandingsResponse = {
        month: "2026-10",
        endsAt: "2026-11-01T00:00:00.000Z",
        participants: 12,
        rows: [
            {
                rank: 1,
                githubLogin: "alice",
                totalPollen: 40,
                supporter: true,
                movement: 0,
            },
            {
                rank: 11,
                githubLogin: "bob",
                totalPollen: 5.5,
                supporter: false,
                movement: 0,
            },
            {
                rank: 12,
                githubLogin: "me",
                totalPollen: 4.5,
                supporter: false,
                movement: 0,
            },
        ],
        you: { githubLogin: "me", rank: 12, totalPollen: 4.5 },
    };
    const html = renderToStaticMarkup(
        createElement(QuestStandings, {
            standings,
            openQuests: [
                { title: "Join the Discord", reward: 1 },
                { title: "Use a text model", reward: 0.25 },
                { title: "Contribute a pull request", reward: 5 },
            ],
            now: Date.parse("2026-10-21T12:00:00.000Z"),
        }),
    );

    expect(html).toContain(">October<");
    expect(html).toContain("11 days left");
    expect(html).toContain("Supporter");
    // A gap of 1 needs a reward above 1, so the quest worth 5 is next. Amounts
    // are the sprout and the number, so compare the text between tags.
    expect(html.split(/<[^>]+>/).join("")).toContain(
        "$1 more to pass @bob. “Contribute a pull request” earns $5.",
    );
});

test("rendered standings show the minimum increment for a tied row", () => {
    const standings: QuestStandingsResponse = {
        month: "2026-10",
        endsAt: "2026-11-01T00:00:00.000Z",
        participants: 2,
        rows: [
            {
                rank: 1,
                githubLogin: "alice",
                totalPollen: 4.5,
                supporter: true,
                movement: 0,
            },
            {
                rank: 2,
                githubLogin: "me",
                totalPollen: 4.5,
                supporter: false,
                movement: 0,
            },
        ],
        you: { githubLogin: "me", rank: 2, totalPollen: 4.5 },
    };
    const html = renderToStaticMarkup(
        createElement(QuestStandings, {
            standings,
            openQuests: [{ title: "Use a text model", reward: 0.25 }],
            now: Date.parse("2026-10-21T12:00:00.000Z"),
        }),
    );

    expect(html.split(/<[^>]+>/).join("")).toContain(
        "$0.25 more to pass @alice. “Use a text model” earns $0.25.",
    );
});

test("monthly standings show movement since the start of today from the ledger", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");
    const now = new Date("2030-03-15T12:00:00.000Z");
    const day = (date: string) => new Date(`${date}T08:00:00.000Z`);
    // Before today: alice 10, bob 8, carol 5. Today carol earns 6 and jumps
    // to the top, and dave joins the race with 3.
    mocks.tinybird.state.questBoardRowsResponse = [
        boardRow("movement-alice", { monthly: 10, yesterday: 10 }),
        boardRow("movement-bob", { monthly: 8, yesterday: 8 }),
        boardRow("movement-carol", { monthly: 11, yesterday: 5 }),
        boardRow("movement-dave", { monthly: 3 }),
    ];

    await refreshQuestBoards(env, 0, now);
    const standings = await getQuestStandings(env, "Movement-Dave", now);
    expect(
        standings.rows.map((row) => [row.rank, row.githubLogin, row.movement]),
    ).toEqual([
        [1, "movement-carol", 2],
        [2, "movement-alice", -1],
        [3, "movement-bob", -1],
        [4, "movement-dave", null],
    ]);
    const stale = await getQuestStandings(
        env,
        "Movement-Dave",
        day("2030-03-16"),
    );
    expect(stale.rows).toEqual(
        standings.rows.map((row) => ({ ...row, movement: null })),
    );
    expect(
        await getQuestStandings(env, "Movement-Dave", day("2030-04-01")),
    ).toEqual({
        month: "2030-04",
        endsAt: "2030-05-01T00:00:00.000Z",
        participants: 0,
        rows: [],
        you: { githubLogin: "movement-dave", rank: null, totalPollen: 0 },
    });
    // The board still exposes only logins and quest credit totals.
    expect(Object.keys(standings.rows[0]).sort()).toEqual([
        "githubLogin",
        "movement",
        "rank",
        "supporter",
        "totalPollen",
    ]);
});

test("rendered standings give the podium medals and show movement", () => {
    const standings: QuestStandingsResponse = {
        month: "2026-10",
        endsAt: "2026-11-01T00:00:00.000Z",
        participants: 5,
        rows: [
            {
                rank: 1,
                githubLogin: "carol",
                totalPollen: 11,
                supporter: false,
                movement: 2,
            },
            {
                rank: 2,
                githubLogin: "alice",
                totalPollen: 10,
                supporter: false,
                movement: -1,
            },
            {
                rank: 3,
                githubLogin: "bob",
                totalPollen: 8,
                supporter: false,
                movement: 0,
            },
            {
                rank: 4,
                githubLogin: "me",
                totalPollen: 3,
                supporter: false,
                movement: null,
            },
        ],
        you: { githubLogin: "me", rank: 4, totalPollen: 3 },
    };
    const html = renderToStaticMarkup(
        createElement(QuestStandings, {
            standings,
            openQuests: [],
            now: Date.parse("2026-10-21T12:00:00.000Z"),
        }),
    );

    expect(html).toMatch(/aria-label="Rank 1"[^>]*>🥇</);
    expect(html).toMatch(/aria-label="Rank 2"[^>]*>🥈</);
    expect(html).toMatch(/aria-label="Rank 3"[^>]*>🥉</);
    expect(html).toContain("↑2");
    expect(html).toContain("Up 2 since yesterday");
    expect(html).toContain("↓1");
    expect(html).toContain("Down 1 since yesterday");
    expect(html).toContain("New on the board today");
    // An unchanged rank stays quiet.
    expect(html.match(/title="(Up|Down) /g)).toHaveLength(2);
});

test("claimed rewards copy to Tinybird in claim order from a confirmed cursor", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");
    const db = drizzle(env.DB, { schema });
    const now = new Date("2030-03-15T12:00:00.000Z");
    const minutesAgo = (minutes: number) =>
        new Date(now.getTime() - minutes * 60_000);
    await db.insert(schema.user).values({
        id: "copy-builder",
        name: "Copy builder",
        email: "copy-builder@example.com",
        githubId: 7_100_000,
        githubUsername: "copy-builder",
    });
    const addRewards = (rewards: [string, Date | null][]) =>
        db.insert(schema.rewards).values(
            rewards.map(([id, claimedAt]) => ({
                id,
                idempotencyKey: id,
                userId: "copy-builder",
                questId: "merged_pr",
                title: id,
                pollenAmount: 1,
                balanceBucket: "tier",
                earnedAt: minutesAgo(3 * 24 * 60),
                claimedAt,
            })),
        );
    const copiedIds = () =>
        mocks.tinybird.state.questRewardEvents.map((row) => row.id);
    const cursor = () => env.KV.get("quests:reward-copy:v3", "json");

    // Claim order decides. Unclaimed rewards wait, and so do claims from the
    // last minute, which may still be saving.
    await addRewards([
        ["copy-a", minutesAgo(5)],
        ["copy-b", minutesAgo(120)],
        ["copy-c", minutesAgo(30)],
        ["copy-unclaimed", null],
        ["copy-settling", new Date(now.getTime() - 30_000)],
    ]);
    // Two-row pages: the copy needs a second page.
    expect(await copyRewardsToTinybird(env, 0, now, 2)).toBe(true);
    expect(copiedIds()).toEqual(["copy-b", "copy-c", "copy-a"]);
    expect(mocks.tinybird.state.questRewardEvents[0]).toEqual({
        environment: env.ENVIRONMENT,
        id: "copy-b",
        user_id: "copy-builder",
        quest_id: "merged_pr",
        pollen_amount: 1,
        earned_at: "2030-03-12 12:00:00",
        claimed_at: "2030-03-15 10:00:00",
    });
    expect(await cursor()).toEqual({
        claimedAt: minutesAgo(5).getTime() / 1000,
        id: "copy-a",
    });

    // A reward claimed later is copied then, and nothing older is resent.
    // The refresh copies it, then publishes Tinybird's boards.
    mocks.tinybird.state.questRewardEvents = [];
    await db
        .update(schema.rewards)
        .set({ claimedAt: minutesAgo(2) })
        .where(eq(schema.rewards.id, "copy-unclaimed"));
    const publishMonthly = async (monthly: number) => {
        mocks.tinybird.state.questBoardRowsResponse = [
            boardRow("copy-builder", { quests: 1, pollen: monthly, monthly }),
        ];
        await refreshQuestBoards(env, 0, now);
        return (await getQuestStandings(env, "copy-builder", now)).you
            ?.totalPollen;
    };
    expect(await publishMonthly(4)).toBe(4);
    expect(copiedIds()).toEqual(["copy-unclaimed"]);
    const boardCall = mocks.tinybird.state.pipeCalls.find((call) =>
        call.url.includes("quest_board_rows"),
    );
    // Enter passes the competition rules, so they stay defined in one place.
    expect(boardCall?.query).toEqual({
        environment: env.ENVIRONMENT,
        before: "2030-03-15 12:00:00",
        month_start: "2030-03-01 00:00:00",
        today_start: "2030-03-15 00:00:00",
        admin_user_ids: expect.stringContaining(
            "Py5RZYN9c10OsC1fjUYiqMYjttf0PLGv",
        ),
        excluded_github_id: "314960022",
        supporter_quest_ids: expect.stringContaining("first_top_up"),
    });

    // Claims in the same second split across pages are all copied.
    mocks.tinybird.state.questRewardEvents = [];
    await addRewards([
        ["copy-same-2", minutesAgo(1.5)],
        ["copy-same-1", minutesAgo(1.5)],
    ]);
    expect(await copyRewardsToTinybird(env, 0, now, 1)).toBe(true);
    expect(copiedIds()).toEqual(["copy-same-1", "copy-same-2"]);

    // Tinybird refusing a row keeps the cursor, so the next run resends it,
    // and visitors keep the last published boards meanwhile.
    const confirmed = await cursor();
    await addRewards([["copy-simulate_tinybird_error", minutesAgo(1.2)]]);
    await expect(copyRewardsToTinybird(env, 0, now)).rejects.toThrow(
        "Tinybird took 0/1 rewards",
    );
    expect(await cursor()).toEqual(confirmed);
    expect(await publishMonthly(5)).toBe(4);
});
