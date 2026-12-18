import { env, SELF } from "cloudflare:test";
import { signSessionToken } from "@shared/auth/session-token.ts";
import {
    claimReward,
    recordRewards,
    rewardKey,
} from "@shared/billing/rewards.ts";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, vi } from "vitest";
import issueRewardMigration from "../drizzle/0058_rekey_issue_rewards.sql?raw";
import {
    checkQuestsForUser,
    previousQuestClaims,
} from "../src/services/quest-checker.ts";
import * as agentUsage from "../src/services/quests/groups/agent-usage.ts";
import * as discordCommunity from "../src/services/quests/groups/discord-community.ts";
import * as referrals from "../src/services/quests/groups/referrals.ts";
import * as questIndex from "../src/services/quests/index.ts";
import type { QuestGroup } from "../src/services/quests/types.ts";
import { createApiKeyViaApi, test } from "./fixtures.ts";
import type { MockGithubState } from "./mocks/github.ts";

const LEGACY_FIRST_TOP_UP_QUEST_ID = "first_top_up";
const LEGACY_TOP_UP_100_QUEST_ID = "top_up_100";
const TOP_UP_SINCE_LAUNCH_QUEST_ID = "top_up_since_launch";
const TOP_UP_100_SINCE_LAUNCH_QUEST_ID = "top_up_100_since_launch";
const FIRST_AUTO_TOP_UP_QUEST_ID = "first_auto_top_up";
const QUEST_REWARDS_LAUNCH_CUTOFF_MILLIS = Date.parse(
    "2026-06-21T00:00:00.000Z",
);
const BEFORE_QUEST_REWARDS_LAUNCH_MILLIS =
    QUEST_REWARDS_LAUNCH_CUTOFF_MILLIS - 1;
const AFTER_QUEST_REWARDS_LAUNCH_DATE = new Date("2026-06-22T00:00:00.000Z");

test("omits the Discord quest when its configuration is incomplete", async () => {
    const ctx = {
        db: drizzle(env.DB, { schema }),
        env: {
            ...env,
            DISCORD_BOT_TOKEN: "",
        } as unknown as CloudflareBindings,
    };

    await expect(discordCommunity.listQuestCards(ctx)).resolves.toEqual([]);
    await expect(
        discordCommunity.evaluateUser(ctx, {
            id: "unused",
            githubId: null,
            githubUsername: null,
        }),
    ).resolves.toEqual({ proposals: [] });
});

type SeedQuestIssue = {
    issueNumber: number;
    title: string;
    goal: string;
    // Adds the reward-<reward> label.
    reward: keyof typeof QUEST_CATEGORY_LABELS | null;
    assigneeGithubId?: number | null;
    assigneeLogin?: string | null;
    closed?: boolean;
    // When set, a merged PR closes the issue (→ "completed" / payable).
    completedByPrNumber?: number | null;
    completedByGithubId?: number | null;
    completedByLogin?: string | null;
    // A reopened multi-winner quest: still open, but GitHub keeps the merged
    // PRs that closed it before it was reopened.
    reopened?: boolean;
    createdAt?: Date;
    updatedAt?: Date;
};

// A quest's bounty is its category label's PR amount.
const QUEST_CATEGORY_LABELS = {
    0.5: "reward-helpful",
    3: "reward-solid",
    10: "reward-substantial",
    25: "reward-major",
};

// Seed a QUEST bounty into the GitHub mock exactly as the lazy GitHub
// reader sees it: issue fields plus the PRs that GitHub says closed it.
function seedQuestIssue(github: MockGithubState, issue: SeedQuestIssue): void {
    const assigneeGithubId = issue.assigneeGithubId ?? null;
    const assigneeLogin = issue.assigneeLogin ?? null;
    const completedBy = issue.completedByPrNumber ?? null;
    const completedByGithubId = issue.completedByGithubId ?? null;
    const completedByLogin = issue.completedByLogin ?? null;
    const created = issue.createdAt ?? new Date("2026-06-01T00:00:00Z");
    const updated = issue.updatedAt ?? new Date("2026-11-06T00:00:00Z");
    const isClosed =
        !issue.reopened && (completedBy !== null || issue.closed === true);

    github.questIssues.push({
        number: issue.issueNumber,
        state: isClosed ? "closed" : "open",
        title: issue.title,
        html_url: `https://github.com/pollinations/pollinations/issues/${issue.issueNumber}`,
        body: `### Goal\n${issue.goal}`,
        created_at: created.toISOString(),
        updated_at: updated.toISOString(),
        closed_at: isClosed ? updated.toISOString() : null,
        user: { login: "maintainer" },
        assignees: assigneeLogin
            ? [{ login: assigneeLogin, databaseId: assigneeGithubId }]
            : [],
        labels: [
            { name: "QUEST" },
            ...(issue.reward !== null
                ? [{ name: QUEST_CATEGORY_LABELS[issue.reward] }]
                : []),
        ],
        closedByPullRequestsReferences:
            completedBy !== null
                ? [
                      {
                          number: completedBy,
                          mergedAt: updated.toISOString(),
                          author: { databaseId: completedByGithubId },
                      },
                  ]
                : [],
        // The PR's merge actually closed the issue: a close event exists.
        closedByPrs: completedBy !== null ? [completedBy] : [],
    });

    if (completedBy !== null && completedByLogin) {
        github.mergedPullRequests.push({
            number: completedBy,
            authorLogin: completedByLogin,
            authorId: completedByGithubId ?? undefined,
            mergedAt: updated.toISOString(),
            closingIssues: [issue.issueNumber],
        });
    }
}

async function getOnlyUser() {
    const db = drizzle(env.DB, { schema });
    const users = await db
        .select({
            id: schema.user.id,
            githubId: schema.user.githubId,
            packBalance: schema.user.packBalance,
            tierBalance: schema.user.tierBalance,
            githubUsername: schema.user.githubUsername,
        })
        .from(schema.user)
        .limit(1);

    const user = users[0];
    if (!user) throw new Error("Expected fixture user");
    return user;
}

test("issue reward migration embeds the legacy winner's GitHub id", async ({
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    if (user.githubId === null) throw new Error("Expected fixture GitHub id");

    const questId = "github:issue:legacy-migration";
    const legacyKey = `quest:${questId}`;
    await db.insert(schema.rewards).values({
        id: legacyKey,
        idempotencyKey: legacyKey,
        userId: user.id,
        questId,
        title: "Legacy issue reward",
        pollenAmount: 5,
        balanceBucket: "tier",
        earnedAt: new Date(),
    });

    await env.DB.prepare(issueRewardMigration).run();
    await env.DB.prepare(issueRewardMigration).run();

    const [reward] = await db
        .select({ idempotencyKey: schema.rewards.idempotencyKey })
        .from(schema.rewards)
        .where(eq(schema.rewards.id, legacyKey));
    expect(reward?.idempotencyKey).toBe(`${legacyKey}:github:${user.githubId}`);

    const unmappedKey = "quest:github:issue:unmapped";
    await db.insert(schema.rewards).values({
        id: unmappedKey,
        idempotencyKey: unmappedKey,
        userId: null,
        questId: "github:issue:unmapped",
        title: "Unmapped legacy issue reward",
        pollenAmount: 5,
        balanceBucket: "tier",
        earnedAt: new Date(),
    });
    await expect(env.DB.prepare(issueRewardMigration).run()).rejects.toThrow();
});

/** Distinct GitHub id per fixture account — github_id is unique. */
function hashGithubId(seed: string): number {
    let hash = 0;
    for (const char of seed)
        hash = (hash * 31 + char.charCodeAt(0)) % 1_000_000;
    return 1_000_000 + hash;
}

async function seedByopConnections(
    ownerUserId: string,
    count: number,
    prefix: string,
): Promise<string[]> {
    const db = drizzle(env.DB, { schema });
    const now = new Date();
    const userIds = Array.from(
        { length: count },
        (_, index) => `${prefix}-user-${index}`,
    );
    const appKeyId = `${prefix}-app-key`;

    await db.insert(schema.user).values(
        userIds.map((id, index) => ({
            id,
            name: id,
            email: `${id}@example.com`,
            githubId: hashGithubId(`${prefix}-${index}`),
            createdAt: now,
            updatedAt: now,
        })),
    );
    await db.insert(schema.apikey).values({
        id: appKeyId,
        key: `pk_${prefix}`,
        referenceId: ownerUserId,
        createdAt: now,
        updatedAt: now,
    });
    const userKeys = userIds.map((userId, index) => ({
        id: `${prefix}-user-key-${index}`,
        key: `sk_${prefix}_${index}`,
        referenceId: userId,
        byopClientKeyId: appKeyId,
        createdAt: now,
        updatedAt: now,
    }));
    for (let offset = 0; offset < userKeys.length; offset += 5) {
        await db
            .insert(schema.apikey)
            .values(userKeys.slice(offset, offset + 5));
    }
    return userIds;
}

async function createUsageApiKey(accountToken: string, name: string) {
    const created = await createApiKeyViaApi(accountToken, {
        name,
        accountPermissions: ["usage"],
    });
    return created.key;
}

test("recordRewards dedups on idempotency key and claimReward credits once", async ({
    sessionToken: _sessionToken,
}) => {
    // recordRewards is the generic idempotent write: it records a key once and
    // records distinct keys independently. claimReward is the only path that
    // credits balance, and it is also idempotent.
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    const questId = "github:merged_pr_author";
    const title = "Merge a pull request";
    const rewardAmount = 1;
    const bucket = "tier";

    const firstEventKey = `quest:${questId}:user:${user.id}:event:pr-123`;
    const secondEventKey = `quest:${questId}:user:${user.id}:event:pr-124`;

    const first = await recordRewards(db, [
        {
            idempotencyKey: firstEventKey,
            userId: user.id,
            questId,
            title,
            amount: rewardAmount,
            bucket,
        },
    ]);
    const duplicate = await recordRewards(db, [
        {
            idempotencyKey: firstEventKey,
            userId: user.id,
            questId,
            title,
            amount: rewardAmount,
            bucket,
        },
    ]);
    const secondEvent = await recordRewards(db, [
        {
            idempotencyKey: secondEventKey,
            userId: user.id,
            questId,
            title,
            amount: rewardAmount,
            bucket,
        },
    ]);

    expect(first.recorded).toBe(1);
    expect(duplicate.recorded).toBe(0);
    expect(secondEvent.recorded).toBe(1);

    const [balance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(balance?.tierBalance).toBeCloseTo(user.tierBalance ?? 0);

    const firstRewardId = first.rewardIds[0];
    if (!firstRewardId) throw new Error("Expected recorded reward id");
    const claimed = await claimReward(db, {
        rewardId: firstRewardId,
        userId: user.id,
    });
    const duplicateClaim = await claimReward(db, {
        rewardId: firstRewardId,
        userId: user.id,
    });
    expect(claimed.claimed).toBe(true);
    expect(duplicateClaim.claimed).toBe(false);

    const [claimedBalance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(claimedBalance?.tierBalance).toBeCloseTo(
        (user.tierBalance ?? 0) + 1,
    );
});

test("catalog returns quest definitions without ledger stats", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github");
    await env.KV.delete("quests:catalog:v33");

    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
        quests: {
            id: string;
            title: string;
            description: string;
            rewardAmount: number;
            balanceBucket: string;
            state: string;
            goal?: { target: number; unit: string };
            availability?: unknown;
            stats?: unknown;
        }[];
    };
    const byId = new Map(payload.quests.map((quest) => [quest.id, quest]));
    const expectStableCatalogFields = (
        id: string,
        expected: {
            state: string;
            rewardAmount: number;
            balanceBucket: string;
        },
    ) => {
        const quest = byId.get(id);

        expect(quest).toMatchObject(expected);
        expect(typeof quest?.title).toBe("string");
        expect(typeof quest?.description).toBe("string");
    };
    const catalogQuest = byId.get("merged_pr");

    expect(catalogQuest?.state).toBe("available");
    expect(catalogQuest).not.toHaveProperty("availability");
    expect(catalogQuest).not.toHaveProperty("stats");
    expectStableCatalogFields(LEGACY_FIRST_TOP_UP_QUEST_ID, {
        state: "completed",
        rewardAmount: 10,
        balanceBucket: "tier",
    });
    expectStableCatalogFields(LEGACY_TOP_UP_100_QUEST_ID, {
        state: "completed",
        rewardAmount: 50,
        balanceBucket: "tier",
    });
    expectStableCatalogFields(TOP_UP_SINCE_LAUNCH_QUEST_ID, {
        state: "available",
        rewardAmount: 5,
        balanceBucket: "tier",
    });
    expectStableCatalogFields(TOP_UP_100_SINCE_LAUNCH_QUEST_ID, {
        state: "available",
        rewardAmount: 50,
        balanceBucket: "tier",
    });
    expect(byId.get(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)?.goal).toEqual({
        target: 100,
        unit: "pollen",
    });
    expectStableCatalogFields("app_listed", {
        state: "available",
        rewardAmount: 10,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("use_app", {
        state: "available",
        rewardAmount: 0.25,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("connect_polli_cli", {
        state: "available",
        rewardAmount: 1,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("join_discord", {
        state: "available",
        rewardAmount: 1,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("discord_boost", {
        state: "completed",
        rewardAmount: 20,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("discord_level_10", {
        state: "available",
        rewardAmount: 2,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("discord_level_20", {
        state: "available",
        rewardAmount: 5,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("app_active", {
        state: "completed",
        rewardAmount: 7,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("early_adopter", {
        state: "coming_soon",
        rewardAmount: 2,
        balanceBucket: "tier",
    });
    expect(byId.get("early_adopter")?.title).toBe("Early adopter");
    expectStableCatalogFields("github_established", {
        state: "completed",
        rewardAmount: 1,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("app_paid_request", {
        state: "completed",
        rewardAmount: 15,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("app_users_10", {
        state: "completed",
        rewardAmount: 3,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("create_used_agent", {
        state: "completed",
        rewardAmount: 2,
        balanceBucket: "tier",
    });
    expectStableCatalogFields("app_pollen_10", {
        state: "available",
        rewardAmount: 10,
        balanceBucket: "tier",
    });
    expect(byId.get("app_pollen_10")?.goal).toEqual({
        target: 3,
        unit: "pollen",
    });
});

test("catalog lists the pull request and issue rewards", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github");
    await env.KV.delete("quests:catalog:v33");

    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
        quests: {
            id: string;
            title: string;
            description: string;
            category: string;
            state: string;
            rewardAmount: number;
            balanceBucket: string;
            url: string | null;
        }[];
    };
    expect(
        payload.quests.find((quest) => quest.id === "merged_pr"),
    ).toMatchObject({
        category: "contribute",
        state: "available",
        repeatable: true,
        rewardAmount: 3,
        balanceBucket: "tier",
    });
    expect(
        payload.quests.find((quest) => quest.id === "reported_merged_issue"),
    ).toMatchObject({
        category: "contribute",
        state: "available",
        repeatable: true,
        rewardAmount: 1,
        balanceBucket: "tier",
        url: "https://github.com/pollinations/pollinations/issues/new/choose",
    });
});

test("catalog hides assigned and closed GitHub quest issues", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github");
    await env.KV.delete("quests:catalog:v33");

    seedQuestIssue(mocks.github.state, {
        issueNumber: 801,
        title: "Open bounty",
        goal: "Still available.",
        reward: 3,
        assigneeGithubId: 123456,
        assigneeLogin: "interested-contributor",
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 802,
        title: "Closed without merge",
        goal: "Closed by maintainers without a merged quest PR.",
        reward: 10,
        closed: true,
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 803,
        title: "Merged bounty",
        goal: "Closed by a merged quest PR.",
        reward: 10,
        completedByPrNumber: 1803,
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 804,
        title: "Unassigned bounty",
        goal: "Still available.",
        reward: 10,
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 808,
        title: "Quest without a reward label",
        goal: "Not a bounty yet.",
        reward: null,
    });

    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
        quests: {
            id: string;
            state: string;
        }[];
    };
    const byId = new Map(payload.quests.map((quest) => [quest.id, quest]));

    expect(byId.get("github:issue:801")?.state).toBe("completed");
    expect(byId.has("github:issue:802")).toBe(false);
    expect(byId.get("github:issue:803")?.state).toBe("completed");
    expect(byId.get("github:issue:804")?.state).toBe("available");
    expect(byId.has("github:issue:808")).toBe(false);
});

test("catalog keeps the last GitHub quest issues while GitHub is rate limited", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github");
    seedQuestIssue(mocks.github.state, {
        issueNumber: 805,
        title: "Listed bounty",
        goal: "Still available.",
        reward: 10,
    });
    const catalogIds = async () => {
        await env.KV.delete("quests:catalog:v33");
        const response = await SELF.fetch(
            "http://localhost:3000/api/quests/catalog",
        );
        expect(response.status).toBe(200);
        const payload = (await response.json()) as { quests: { id: string }[] };
        return payload.quests.map((quest) => quest.id);
    };
    expect(await catalogIds()).toContain("github:issue:805");

    mocks.github.state.failQuestSearch = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    try {
        expect(await catalogIds()).toContain("github:issue:805");
    } finally {
        vi.useRealTimers();
    }
});

test("quest checks reuse the GitHub quest issues the catalog just fetched", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");
    seedQuestIssue(mocks.github.state, {
        issueNumber: 806,
        title: "Merged bounty",
        goal: "Merge the quest PR.",
        reward: 10,
        completedByPrNumber: 1806,
        completedByGithubId: user.githubId,
        completedByLogin: user.githubUsername,
    });
    await env.KV.delete("quests:catalog:v33");

    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);

    // A check within the cache window must not search GitHub again.
    mocks.github.state.questIssues = [];
    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ idempotencyKey: schema.rewards.idempotencyKey })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "github:issue:806"));
    expect(rewards).toEqual([
        { idempotencyKey: `quest:github:issue:806:github:${user.githubId}` },
    ]);
});

test("catalog keeps a reopened multi-winner quest available", async ({
    mocks,
}) => {
    await mocks.enable("github");
    await env.KV.delete("quests:catalog:v33");

    // Multi-winner quests are reopened after each winner, but GitHub keeps the
    // merged PRs that closed them before the reopen.
    seedQuestIssue(mocks.github.state, {
        issueNumber: 807,
        title: "Reopened multi-winner bounty",
        goal: "Still open for more entries after an earlier winner.",
        reward: 10,
        completedByPrNumber: 1807,
        reopened: true,
    });

    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
        quests: { id: string; state: string }[];
    };
    const quest = payload.quests.find(
        (candidate) => candidate.id === "github:issue:807",
    );

    expect(quest?.state).toBe("available");
});

test("account quests merge earned rewards into completed status", async ({
    mocks,
    accountToken,
}) => {
    const db = drizzle(env.DB, { schema });
    await mocks.enable("github", "tinybird");
    await env.KV.delete("quests:catalog:v33");
    const user = await getOnlyUser();

    const createKeyResponse = await SELF.fetch(
        "http://localhost:3000/api/account/keys",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({
                name: "quest-status-key",
                accountPermissions: ["usage"],
            }),
        },
    );
    expect(createKeyResponse.status).toBe(200);
    const createdKey = (await createKeyResponse.json()) as { key: string };

    const recorded = await recordRewards(db, [
        {
            idempotencyKey: `quest:test-earned:${user.id}`,
            userId: user.id,
            questId: "use_app",
            title: "Use a Pollinations app",
            amount: 0.25,
            bucket: "tier",
        },
    ]);
    expect(recorded.recorded).toBe(1);

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/quests",
        {
            headers: {
                authorization: `Bearer ${createdKey.key}`,
            },
        },
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
        quests: {
            id: string;
            state: string;
            status: string;
            reward: { id: string; claimedAt: string | null } | null;
        }[];
    };
    const byId = new Map(payload.quests.map((quest) => [quest.id, quest]));

    expect(byId.get("use_app")).toMatchObject({
        state: "available",
        status: "completed",
        reward: {
            id: recorded.rewardIds[0],
            claimedAt: null,
        },
    });
    expect(byId.get(LEGACY_FIRST_TOP_UP_QUEST_ID)).toMatchObject({
        state: "completed",
        status: "completed",
        reward: null,
    });

    const usageKey = await createUsageApiKey(accountToken, "quest-usage-key");
    const usageResponse = await SELF.fetch(
        "http://localhost:3000/api/account/quests",
        {
            headers: {
                authorization: `Bearer ${usageKey}`,
            },
        },
    );
    expect(usageResponse.status).toBe(200);
    const usagePayload = (await usageResponse.json()) as typeof payload;
    const usageById = new Map(
        usagePayload.quests.map((quest) => [quest.id, quest]),
    );
    expect(usageById.get("use_app")).toMatchObject({
        status: "completed",
        reward: {
            id: recorded.rewardIds[0],
        },
    });
});

test("quest check records product rewards and claim endpoint credits one", async ({
    apiKey: _apiKey,
    mocks,
    accountToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await db.insert(schema.stripeCheckoutCredits).values([
        {
            sessionId: `cs_test_${user.id}_1`,
            eventId: `evt_${user.id}_1`,
            eventType: "checkout.session.completed",
            userId: user.id,
            pollenCredited: 60,
            createdAt: new Date(),
        },
        {
            sessionId: `cs_test_${user.id}_2`,
            eventId: `evt_${user.id}_2`,
            eventType: "checkout.session.completed",
            userId: user.id,
            pollenCredited: 41,
            createdAt: new Date(),
        },
    ]);

    const checkResponse = await SELF.fetch(
        "http://localhost:3000/api/account/quests/check",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accountToken}`,
            },
        },
    );
    expect(checkResponse.status).toBe(200);
    const checkPayload = (await checkResponse.json()) as {
        success: boolean;
        recorded: number;
    };
    // Behavior, not exact catalog: a check records at least one reward and is
    // idempotent (a second check records nothing new).
    expect(checkPayload.success).toBe(true);
    expect(checkPayload.recorded).toBeGreaterThan(0);

    const secondCheck = await checkQuestsForUser(env, user.id);
    expect(secondCheck.recorded).toBe(0);

    const [balance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    // The fixture key already earned and auto-claimed the first-key reward;
    // the top-up reward waits for a manual claim.
    expect(balance?.tierBalance).toBeCloseTo(user.tierBalance ?? 0);

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/quests/rewards",
        {
            headers: {
                Authorization: `Bearer ${accountToken}`,
            },
        },
    );
    expect(response.status).toBe(200);

    const payload = (await response.json()) as {
        rewards: {
            id: string;
            questId: string | null;
            title: string;
            pollenAmount: number;
            balanceBucket: string;
            earnedAt: string;
            claimedAt: string | null;
        }[];
    };

    // History shape, not exact catalog: no internal fields leak, the API-key
    // reward auto-claims, and another earned reward remains manually claimable.
    expect(payload.rewards.length).toBeGreaterThan(0);
    for (const reward of payload.rewards) {
        expect(reward).not.toHaveProperty("idempotencyKey");
        expect(reward).not.toHaveProperty("source");
        expect(reward).not.toHaveProperty("sourceRef");
        expect(reward).not.toHaveProperty("metadata");
        expect(reward).not.toHaveProperty("metadataJson");
        expect(typeof reward.earnedAt).toBe("string");
    }
    const firstApiKeyReward = payload.rewards.find(
        (reward) => reward.questId === "first_api_key",
    );
    if (!firstApiKeyReward) throw new Error("Expected first API key reward");
    expect(firstApiKeyReward.claimedAt).not.toBeNull();

    const topUpReward = payload.rewards.find(
        (reward) => reward.questId === TOP_UP_SINCE_LAUNCH_QUEST_ID,
    );

    if (!topUpReward) throw new Error("Expected top-up reward");
    expect(topUpReward.claimedAt).toBeNull();
    const claimResponse = await SELF.fetch(
        `http://localhost:3000/api/account/quests/rewards/${topUpReward.id}/claim`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accountToken}`,
            },
        },
    );
    expect(claimResponse.status).toBe(200);
    const claimPayload = (await claimResponse.json()) as {
        claimed: boolean;
        reward: { claimedAt: string | null; pollenAmount: number };
    };
    expect(claimPayload.claimed).toBe(true);
    expect(claimPayload.reward.claimedAt).not.toBeNull();
    expect(claimPayload.reward.pollenAmount).toBe(5);

    const [claimedBalance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(claimedBalance?.tierBalance).toBeCloseTo(
        (user.tierBalance ?? 0) + 5,
    );
});

test("top-up 100 quest records for exactly $100 in top-ups", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: `cs_test_${user.id}_exact_100`,
        eventId: `evt_${user.id}_exact_100`,
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 100,
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });

    const result = await checkQuestsForUser(env, user.id);

    expect(result.progress).toContainEqual({
        questId: TOP_UP_100_SINCE_LAUNCH_QUEST_ID,
        current: 100,
        target: 100,
        unit: "pollen",
    });

    const rewards = await db
        .select({
            questId: schema.rewards.questId,
            idempotencyKey: schema.rewards.idempotencyKey,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has(TOP_UP_SINCE_LAUNCH_QUEST_ID)).toBe(true);
    expect(questIds.has(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)).toBe(true);
    expect(questIds.has(LEGACY_FIRST_TOP_UP_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_TOP_UP_100_QUEST_ID)).toBe(false);
    expect(
        rewards.find(
            (reward) => reward.questId === TOP_UP_100_SINCE_LAUNCH_QUEST_ID,
        ),
    ).toMatchObject({
        idempotencyKey: `quest:${TOP_UP_100_SINCE_LAUNCH_QUEST_ID}:github:${user.githubId}`,
    });
});

test("top-up quests ignore paid top-ups before quest launch", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await env.DB.prepare(
        `INSERT INTO stripe_checkout_credits (
            session_id,
            event_id,
            event_type,
            user_id,
            pollen_credited,
            created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
        .bind(
            `cs_test_${user.id}_old_100`,
            `evt_${user.id}_old_100`,
            "checkout.session.completed",
            user.id,
            100,
            BEFORE_QUEST_REWARDS_LAUNCH_MILLIS,
        )
        .run();

    const result = await checkQuestsForUser(env, user.id);

    expect(result.progress).toContainEqual({
        questId: TOP_UP_100_SINCE_LAUNCH_QUEST_ID,
        current: 0,
        target: 100,
        unit: "pollen",
    });

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has(TOP_UP_SINCE_LAUNCH_QUEST_ID)).toBe(false);
    expect(questIds.has(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_FIRST_TOP_UP_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_TOP_UP_100_QUEST_ID)).toBe(false);
});

test("top-up quests ignore Polar top-ups", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await db.insert(schema.polarCheckoutCredits).values({
        orderId: `polar_order_${user.id}_first_top_up`,
        eventId: `polar:${user.id}:first_top_up`,
        eventType: "polar.order.paid",
        userId: user.id,
        pollenCredited: 40,
        polarCreatedAt: AFTER_QUEST_REWARDS_LAUNCH_DATE.getTime(),
        amount: 2000,
        totalAmount: 2400,
        currency: "usd",
        customerId: `polar_customer_${user.id}`,
        productId: "polar_product_20x2",
        productName: "20 pollen + 20 FREE",
        productSlug: "v1:product:pack:20x2",
        metadataJson: JSON.stringify({ source: "test" }),
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has(TOP_UP_SINCE_LAUNCH_QUEST_ID)).toBe(false);
    expect(questIds.has(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_FIRST_TOP_UP_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_TOP_UP_100_QUEST_ID)).toBe(false);
});

test("top-up 100 quest only sums top-ups since quest launch", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await env.DB.prepare(
        `INSERT INTO stripe_checkout_credits (
            session_id,
            event_id,
            event_type,
            user_id,
            pollen_credited,
            created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
        .bind(
            `cs_test_${user.id}_old_80`,
            `evt_${user.id}_old_80`,
            "checkout.session.completed",
            user.id,
            80,
            BEFORE_QUEST_REWARDS_LAUNCH_MILLIS,
        )
        .run();
    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: `cs_test_${user.id}_recent_40`,
        eventId: `evt_${user.id}_recent_40`,
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 40,
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });

    const result = await checkQuestsForUser(env, user.id);

    expect(result.progress).toContainEqual({
        questId: TOP_UP_100_SINCE_LAUNCH_QUEST_ID,
        current: 40,
        target: 100,
        unit: "pollen",
    });

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has(TOP_UP_SINCE_LAUNCH_QUEST_ID)).toBe(true);
    expect(questIds.has(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_FIRST_TOP_UP_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_TOP_UP_100_QUEST_ID)).toBe(false);
});

test("top-up 100 quest sums multiple Stripe checkout rows", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: `cs_test_${user.id}_partial_60`,
        eventId: `evt_${user.id}_partial_60`,
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 60,
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });
    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: `cs_test_${user.id}_partial_40`,
        eventId: `evt_${user.id}_partial_40`,
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 40,
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has(TOP_UP_SINCE_LAUNCH_QUEST_ID)).toBe(true);
    expect(questIds.has(TOP_UP_100_SINCE_LAUNCH_QUEST_ID)).toBe(true);
    expect(questIds.has(LEGACY_FIRST_TOP_UP_QUEST_ID)).toBe(false);
    expect(questIds.has(LEGACY_TOP_UP_100_QUEST_ID)).toBe(false);
});

test("first auto top-up quest records only a paid auto top-up", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    await addAutoTopUp(user.id, "failed", "failed", null);
    await checkQuestsForUser(env, user.id);
    expect(await autoTopUpRewards()).toEqual([]);

    await addAutoTopUp(user.id, "paid", "paid", Date.now());
    await checkQuestsForUser(env, user.id);
    expect(await autoTopUpRewards()).toEqual([{ pollenAmount: 20 }]);
});

test("first auto top-up quest counts auto top-ups paid from launch day", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    // Users already on auto top-up earn it with their next refill.
    await addAutoTopUp(
        user.id,
        "before",
        "paid",
        Date.parse("2026-10-01T00:00:00Z"),
    );
    await checkQuestsForUser(env, user.id);
    expect(await autoTopUpRewards()).toEqual([]);

    // A charge started before launch but paid after it counts.
    await addAutoTopUp(
        user.id,
        "retried",
        "paid",
        Date.parse("2026-10-13T00:01:00Z"),
        Date.parse("2026-10-12T23:59:00Z"),
    );
    await checkQuestsForUser(env, user.id);
    expect(await autoTopUpRewards()).toEqual([{ pollenAmount: 20 }]);
});

const autoTopUpRewards = () =>
    drizzle(env.DB, { schema })
        .select({ pollenAmount: schema.rewards.pollenAmount })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, FIRST_AUTO_TOP_UP_QUEST_ID));

// Timestamps hold milliseconds, as the auto top-up code writes them; drizzle's
// timestamp mode would write seconds.
const addAutoTopUp = (
    userId: string,
    id: string,
    status: string,
    completedAt: number | null,
    createdAt = completedAt ?? Date.now(),
) =>
    env.DB.prepare(
        `INSERT INTO stripe_auto_top_up_attempt (id, user_id, amount_usd, status, created_at, updated_at, completed_at)
        VALUES (?, ?, 5, ?, ?, ?, ?)`,
    )
        .bind(
            `attempt_${userId}_${id}`,
            userId,
            status,
            createdAt,
            createdAt,
            completedAt,
        )
        .run();

test("POST /account/quests/check throttles a user to once per minute", async ({
    apiKey: _apiKey,
    mocks,
    accountToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    const responses = await Promise.all(
        Array.from({ length: 3 }, () =>
            SELF.fetch("http://localhost:3000/api/account/quests/check", {
                method: "POST",
                headers: { Authorization: `Bearer ${accountToken}` },
            }),
        ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
        200, 429, 429,
    ]);
    const second = responses.find((response) => response.status === 429);
    if (!second) throw new Error("Missing throttled response");
    expect(second.headers.get("Retry-After")).toBe("60");
    const body = (await second.json()) as { error: string };
    expect(body.error).toBe("rate_limited");

    // The throttled call must NOT have run the check (no side effects).
    const ledger = await checkQuestsForUser(env, user.id);
    // First call already recorded everything; the service-level idempotency
    // means this direct re-check records nothing new.
    expect(ledger.recorded).toBe(0);
});

test("D1 quest check only records the requested user", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    // Creating the fixture key already recorded this user's first-key reward.

    const secondUserId = "api-key-window-user";
    await db.insert(schema.user).values({
        id: secondUserId,
        name: "API Key Window User",
        email: "api-key-window-user@example.com",
        emailVerified: false,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        githubId: hashGithubId("api-key-window-user"),
        githubUsername: "api-key-window-user",
        tierBalance: 0,
        packBalance: 0,
    });
    await db.insert(schema.apikey).values({
        id: "api-key-window-user-key",
        name: "Window User Key",
        key: "sk_api_key_window_user",
        prefix: "sk",
        referenceId: secondUserId,
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    const second = await checkQuestsForUser(env, user.id);
    expect(second.recorded).toBe(0);

    const rows = await db
        .select({ userId: schema.rewards.userId })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "first_api_key"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe(user.id);

    const third = await checkQuestsForUser(env, secondUserId);
    expect(third.recorded).toBe(1);

    const updatedRows = await db
        .select({ userId: schema.rewards.userId })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "first_api_key"));
    expect(new Set(updatedRows.map((row) => row.userId))).toEqual(
        new Set([user.id, secondUserId]),
    );
});

test("a Google user earns basic quests once, before and after connecting GitHub", async ({
    mocks,
}) => {
    const db = drizzle(env.DB, { schema });
    await mocks.enable("github", "tinybird");
    const userId = "google-quest-user";
    await db.insert(schema.user).values({
        id: userId,
        name: "Google Quest User",
        email: "google-quest-user@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        tierBalance: 0,
        packBalance: 0,
    });
    await db.insert(schema.account).values({
        id: "google-quest-user-account",
        accountId: "google-sub-1",
        providerId: "google",
        userId,
    });
    await db.insert(schema.apikey).values({
        id: "google-quest-user-key",
        name: "Google Quest User Key",
        key: "sk_google_quest_user",
        prefix: "sk",
        referenceId: userId,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    const firstKeyRewards = () =>
        db
            .select({ idempotencyKey: schema.rewards.idempotencyKey })
            .from(schema.rewards)
            .where(eq(schema.rewards.questId, "first_api_key"));

    await checkQuestsForUser(env, userId);
    expect(await firstKeyRewards()).toEqual([
        { idempotencyKey: "quest:first_api_key:google:google-sub-1" },
    ]);

    // Connecting GitHub changes the reward identity, not what was earned.
    await db
        .update(schema.user)
        .set({
            githubId: hashGithubId("google-quest-user"),
            githubUsername: "google-quest-user",
        })
        .where(eq(schema.user.id, userId));
    await checkQuestsForUser(env, userId);
    expect(await firstKeyRewards()).toHaveLength(1);
});

test("a returning Google identity cannot earn the first-key reward again after linking GitHub", async () => {
    const db = drizzle(env.DB, { schema });
    const [old] = await seedSetupAccounts("original", 1, "example.com");
    await earnFirstKey(env, old);
    expect(await tierBalanceOf(old)).toBe(0.25);
    await db.delete(schema.user).where(eq(schema.user.id, old));

    const [replacement] = await seedSetupAccounts(
        "replacement",
        1,
        "example.org",
    );
    await db
        .update(schema.account)
        .set({ accountId: `google-${old}` })
        .where(eq(schema.account.userId, replacement));
    await db
        .update(schema.user)
        .set({ githubId: hashGithubId(replacement) })
        .where(eq(schema.user.id, replacement));
    expect((await earnFirstKey(env, replacement)).recorded).toBe(0);
    expect(await tierBalanceOf(replacement)).toBe(0);
    expect(await previousQuestClaims({ db, env }, replacement)).toEqual({
        first_api_key: "claimed",
    });

    // Reusing the deleted account's email alone establishes no link.
    const [other] = await seedSetupAccounts("other", 1, "example.com");
    await db
        .update(schema.user)
        .set({ email: `${old}@example.com` })
        .where(eq(schema.user.id, other));
    await earnFirstKey(env, other);
    expect(await tierBalanceOf(other)).toBe(0.25);
    expect(await previousQuestClaims({ db, env }, other)).toEqual({});
});

test("a pending Google reward blocks only that quest on a linked replacement", async () => {
    const db = drizzle(env.DB, { schema });
    const [userId] = await seedSetupAccounts("pending", 1, "example.com");
    await db
        .update(schema.user)
        .set({ githubId: hashGithubId(userId) })
        .where(eq(schema.user.id, userId));
    await db.insert(schema.rewards).values({
        id: "previous-top-up",
        idempotencyKey: rewardKey(TOP_UP_SINCE_LAUNCH_QUEST_ID, {
            googleId: `google-${userId}`,
        }),
        questId: TOP_UP_SINCE_LAUNCH_QUEST_ID,
        title: "Top up",
        pollenAmount: 5,
        balanceBucket: "tier",
    });
    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: "replacement-checkout",
        eventId: "replacement-event",
        eventType: "checkout.session.completed",
        userId,
        pollenCredited: 10,
        createdAt: AFTER_QUEST_REWARDS_LAUNCH_DATE,
    });

    await earnFirstKey(env, userId);
    const current = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, userId));
    expect(current).toEqual([{ questId: "first_api_key" }]);
    expect(await previousQuestClaims({ db, env }, userId)).toEqual({
        [TOP_UP_SINCE_LAUNCH_QUEST_ID]: "unclaimed",
    });
    expect(await tierBalanceOf(userId)).toBe(0.25);
});

test("nine-month Early Adopter quest is coming_soon and never records", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    const oldDate = new Date("2025-01-01T00:00:00Z");
    await db
        .update(schema.user)
        .set({ createdAt: oldDate, updatedAt: oldDate })
        .where(eq(schema.user.id, user.id));

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ id: schema.rewards.id })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "early_adopter"));
    expect(rewards).toHaveLength(0);
});

test("app growth quests reward paid usage and ten-user reach, not the first connection", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    mocks.tinybird.state.appUsageResponse = [
        {
            userId: user.id,
            pollenUsed: 11,
            paidPollenUsed: 3.01,
            paidRequests: 1,
        },
    ];
    mocks.tinybird.state.appDirectoryResponse = [
        { github_user_id: String(user.githubId) },
    ];

    const [externalUserId] = await seedByopConnections(user.id, 11, "byop");
    if (!externalUserId) throw new Error("Expected an external BYOP user");

    mocks.tinybird.state.pipeCalls = [];
    await checkQuestsForUser(env, user.id);

    const ownerRewards = await db
        .select({
            questId: schema.rewards.questId,
            userId: schema.rewards.userId,
        })
        .from(schema.rewards);
    const ownerQuestIds = new Set(
        ownerRewards
            .filter(
                (reward) =>
                    reward.userId === user.id &&
                    reward.questId?.startsWith("app_"),
            )
            .map((reward) => reward.questId),
    );
    expect(ownerQuestIds).toEqual(new Set(["app_pollen_10", "app_listed"]));
    // use_app is live, but the owner has no BYOP-attributed key of their own.
    expect(
        ownerRewards.some(
            (reward) =>
                reward.questId === "use_app" && reward.userId === user.id,
        ),
    ).toBe(false);
    expect(
        mocks.tinybird.state.pipeCalls.some((call) =>
            call.url.includes("/v0/pipes/quest_app_usage.json"),
        ),
    ).toBe(true);
    expect(
        mocks.tinybird.state.pipeCalls.some((call) =>
            call.url.includes("/v0/pipes/app_directory_public.json"),
        ),
    ).toBe(true);

    // use_app is live: the external user's BYOP-attributed key earns it.
    mocks.tinybird.state.pipeCalls = [];
    await checkQuestsForUser(env, externalUserId);
    const externalRewards = await db
        .select({
            questId: schema.rewards.questId,
            userId: schema.rewards.userId,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "use_app"));
    expect(externalRewards).toEqual([
        { questId: "use_app", userId: externalUserId },
    ]);
});

test("Polli CLI quest rewards device-login keys on accounts 3+ days old", async ({
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const owner = await getOnlyUser();
    const [polliUserId, otherUserId, freshPolliUserId] =
        await seedByopConnections(owner.id, 3, "polli-quest");
    if (!polliUserId || !otherUserId || !freshPolliUserId) {
        throw new Error("Expected BYOP users");
    }

    await db
        .update(schema.apikey)
        .set({ byopClientKeyId: "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0" })
        .where(
            inArray(schema.apikey.referenceId, [polliUserId, freshPolliUserId]),
        );
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    await db
        .update(schema.user)
        .set({ createdAt: fourDaysAgo })
        .where(inArray(schema.user.id, [polliUserId, otherUserId]));

    for (const userId of [
        polliUserId,
        otherUserId,
        freshPolliUserId,
        polliUserId,
    ]) {
        await checkQuestsForUser(env, userId, [
            questIndex.ACCOUNT_SETUP_QUEST_GROUP,
        ]);
    }

    const rewards = await db
        .select({
            userId: schema.rewards.userId,
            amount: schema.rewards.pollenAmount,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "connect_polli_cli"));
    expect(rewards).toEqual([{ userId: polliUserId, amount: 1 }]);
});

test("use_app counts only logins into another account's GitHub-linked app", async ({
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const githubOwner = await getOnlyUser();
    // All four start logged in to the GitHub-linked fixture user's app.
    const [ownAppUserId, googleAppUserId, githubAppUserId, polliUserId] =
        await seedByopConnections(githubOwner.id, 4, "use-app");
    if (!ownAppUserId || !googleAppUserId || !githubAppUserId || !polliUserId) {
        throw new Error("Expected BYOP users");
    }

    const now = new Date();
    const googleOwnerId = "use-app-google-owner";
    await db.insert(schema.user).values({
        id: googleOwnerId,
        name: googleOwnerId,
        email: `${googleOwnerId}@example.com`,
        createdAt: now,
        updatedAt: now,
    });
    // Polli CLI's app key; in production its owner is GitHub-linked.
    const polliClientKeyId = "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0";
    // [logged-in user, app key, app owner]
    const appOwners: [string, string, string][] = [
        [ownAppUserId, "use-app-own-app-key", ownAppUserId],
        [googleAppUserId, "use-app-google-app-key", googleOwnerId],
        [polliUserId, polliClientKeyId, githubOwner.id],
    ];
    for (const [userId, appKeyId, ownerId] of appOwners) {
        await db
            .update(schema.apikey)
            .set({ byopClientKeyId: appKeyId })
            .where(eq(schema.apikey.referenceId, userId));
        await db.insert(schema.apikey).values({
            id: appKeyId,
            key: `pk_${appKeyId}`,
            referenceId: ownerId,
            createdAt: now,
            updatedAt: now,
        });
    }

    for (const userId of [
        ownAppUserId,
        googleAppUserId,
        githubAppUserId,
        polliUserId,
    ]) {
        await checkQuestsForUser(env, userId, [
            questIndex.ACCOUNT_SETUP_QUEST_GROUP,
        ]);
    }

    const rewards = await db
        .select({ userId: schema.rewards.userId })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "use_app"));
    expect(new Set(rewards.map((reward) => reward.userId))).toEqual(
        new Set([githubAppUserId, polliUserId]),
    );
});

test("app milestones award their rewards at inclusive thresholds", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    mocks.tinybird.state.appUsageResponse = [
        {
            userId: user.id,
            pollenUsed: 10,
            paidPollenUsed: 3,
            paidRequests: 1,
        },
    ];

    await seedByopConnections(user.id, 10, "milestone");

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({
            questId: schema.rewards.questId,
            pollenAmount: schema.rewards.pollenAmount,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has("app_pollen_10")).toBe(true);
    // Retired milestones never record, even when their old threshold is met.
    expect(questIds.has("app_users_10")).toBe(false);
    expect(questIds.has("app_paid_request")).toBe(false);
    expect(questIds.has("app_active")).toBe(false);
    expect(rewards).toEqual(
        expect.arrayContaining([
            { questId: "app_pollen_10", pollenAmount: 10 },
        ]),
    );
});

test("app milestones do not record below their thresholds, even with quest credit usage", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    mocks.tinybird.state.appUsageResponse = [
        {
            userId: user.id,
            pollenUsed: 100,
            paidPollenUsed: 2.99,
            paidRequests: 100,
        },
    ];

    await seedByopConnections(user.id, 9, "below-milestone");
    const result = await checkQuestsForUser(env, user.id);

    expect(result.progress).toContainEqual({
        questId: "app_pollen_10",
        current: 2.99,
        target: 3,
        unit: "pollen",
    });

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has("app_paid_request")).toBe(false);
    expect(questIds.has("app_users_10")).toBe(false);
    expect(questIds.has("app_pollen_10")).toBe(false);
});

test("app spending quests do not use gross usage when Paid usage is missing", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    mocks.tinybird.state.appUsageResponse = [
        { userId: user.id, pollenUsed: 100, paidRequests: 1 },
    ];

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select()
        .from(schema.rewards)
        .where(
            inArray(schema.rewards.questId, [
                "app_pollen_10",
                "app_paid_request",
            ]),
        );
    expect(rewards).toHaveLength(0);
});

test("existing app rewards retain their original amounts and remain claimable once", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("tinybird");
    const originalRewards = [
        { questId: "app_active", amount: 7 },
        { questId: "app_users_10", amount: 15 },
        { questId: "app_pollen_10", amount: 3 },
        { questId: "app_paid_request", amount: 15 },
    ];
    mocks.tinybird.state.appUsageResponse = [
        { userId: user.id, pollenUsed: 3, paidPollenUsed: 3, paidRequests: 0 },
    ];
    await recordRewards(
        db,
        originalRewards.map(({ questId, amount }) => ({
            idempotencyKey: rewardKey(questId, user),
            userId: user.id,
            questId,
            title: questId,
            amount,
            bucket: "tier",
        })),
    );
    await seedByopConnections(user.id, 10, "existing-app-rewards");

    const result = await checkQuestsForUser(
        env,
        user.id,
        questIndex.QUEST_GROUPS.filter((group) => group.id === "app-growth"),
    );
    expect(result.success).toBe(true);
    expect(result.recorded).toBe(0);

    const rewards = await db
        .select()
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    expect(rewards).toHaveLength(4);
    for (const reward of rewards) {
        const claim = { rewardId: reward.id, userId: user.id };
        const claimed = await claimReward(db, claim);
        expect(claimed.claimed).toBe(true);
        expect(claimed.reward?.pollenAmount).toBe(
            originalRewards.find(
                (original) => original.questId === reward.questId,
            )?.amount,
        );
        expect((await claimReward(db, claim)).claimed).toBe(false);
    }
    const [balance] = await db
        .select({ value: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(balance?.value).toBeCloseTo((user.tierBalance ?? 0) + 40);
});

test("quest check records model-usage rewards per modality", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    // This user has generated with text, audio and video, but not image.
    mocks.tinybird.state.modelModalitiesResponse = [
        {
            userId: user.id,
            usedText: 1,
            usedImage: 0,
            usedAudio: 1,
            usedVideo: 1,
        },
    ];

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const questIds = new Set(rewards.map((reward) => reward.questId));
    expect(questIds.has("use_text_model")).toBe(true);
    expect(questIds.has("use_audio_model")).toBe(true);
    expect(questIds.has("use_video_model")).toBe(true);
    expect(questIds.has("use_image_model")).toBe(false);

    expect(
        mocks.tinybird.state.pipeCalls.some(
            (call) =>
                call.url.includes("/v0/pipes/quest_model_modalities.json") &&
                call.query.user_id === user.id,
        ),
    ).toBe(true);
});

const AGENT_QUEST_REWARDS: Record<string, number> = {
    use_agent: 0.25,
    create_used_community_model: 2,
};
const NO_AGENT_FLAGS = {
    usedAgent: 0,
    usedCommunityModel: 0,
    createdUsedCommunityModel: 0,
};
const ALL_AGENT_FLAGS = {
    usedAgent: 1,
    usedCommunityModel: 1,
    createdUsedCommunityModel: 1,
};

for (const { flags, expected } of [
    { flags: {}, expected: [] },
    { flags: { usedAgent: 1 }, expected: ["use_agent"] },
    {
        flags: { createdUsedCommunityModel: 1 },
        expected: ["create_used_community_model"],
    },
    {
        flags: ALL_AGENT_FLAGS,
        // The retired community model quest awards nothing new.
        expected: ["create_used_community_model", "use_agent"],
    },
]) {
    test(`agent quests award each milestone once: ${expected.join("+") || "none"}`, async ({
        mocks,
        sessionToken: _sessionToken,
    }) => {
        const user = await getOnlyUser();
        const db = drizzle(env.DB, { schema });
        await mocks.enable("tinybird");
        mocks.tinybird.state.agentUsageResponse = [
            { userId: "another-user", ...ALL_AGENT_FLAGS },
            { userId: user.id, ...NO_AGENT_FLAGS, ...flags },
        ];
        const groups = [{ id: "agent-usage", ...agentUsage }];
        const result = await checkQuestsForUser(env, user.id, groups);
        expect(result.success).toBe(true);
        expect(result.recorded).toBe(expected.length);
        expect((await checkQuestsForUser(env, user.id, groups)).recorded).toBe(
            0,
        );

        const rewards = await db
            .select()
            .from(schema.rewards)
            .where(eq(schema.rewards.userId, user.id));
        expect(rewards.map((r) => r.questId).sort()).toEqual(expected);
        for (const reward of rewards) {
            expect(reward.pollenAmount).toBe(
                AGENT_QUEST_REWARDS[reward.questId],
            );
            expect(reward.balanceBucket).toBe("tier");
            expect(reward.claimedAt).toBeNull();
        }
        expect(mocks.tinybird.state.pipeCalls).toContainEqual({
            url: expect.stringContaining("/v0/pipes/quest_agent_usage.json"),
            query: {
                user_id: user.id,
                github_username: user.githubUsername ?? "",
            },
        });
        for (const reward of rewards) {
            const claim = { rewardId: reward.id, userId: user.id };
            expect((await claimReward(db, claim)).claimed).toBe(true);
            expect((await claimReward(db, claim)).claimed).toBe(false);
        }
        expect((await getOnlyUser()).tierBalance).toBeCloseTo(
            (user.tierBalance ?? 0) +
                rewards.reduce((sum, reward) => sum + reward.pollenAmount, 0),
        );
        expect((await checkQuestsForUser(env, user.id, groups)).recorded).toBe(
            0,
        );
    });
}

test("agent quests ignore another user's milestone rows", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("tinybird");
    mocks.tinybird.state.agentUsageResponse = [
        { userId: "another-user", ...ALL_AGENT_FLAGS },
    ];
    const result = await checkQuestsForUser(env, user.id, [
        { id: "agent-usage", ...agentUsage },
    ]);
    expect(result.success).toBe(true);
    expect(result.recorded).toBe(0);
});

test("quest check ignores Tinybird rows for other users", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    mocks.tinybird.state.modelModalitiesResponse = [
        {
            userId: "different-user",
            usedText: 1,
            usedImage: 0,
            usedAudio: 0,
        },
    ];

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "use_text_model"));
    expect(rewards).toHaveLength(0);
});

test("quest check continues after one group fails", async ({
    apiKey: _apiKey,
    mocks,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    const failingGroup: QuestGroup = {
        id: "test-failing",
        async listQuestCards() {
            return [];
        },
        async evaluateUser(): Promise<never> {
            throw new Error("planned quest failure");
        },
    };

    // Creating the fixture key already earned the first-key reward; clear it so
    // the remaining groups have a reward to record.
    await drizzle(env.DB, { schema })
        .delete(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));

    questIndex.QUEST_GROUPS.unshift(failingGroup);
    try {
        const result = await checkQuestsForUser(env, user.id);
        expect(result.success).toBe(false);
        expect(result.recorded).toBeGreaterThan(0);
        expect(result).not.toHaveProperty("results");
    } finally {
        questIndex.QUEST_GROUPS.shift();
    }
});

test("retired Senior dev quest neither records nor fetches the GitHub profile", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date(
        "2020-01-01T00:00:00Z",
    ).toISOString();
    await mocks.enable("github", "tinybird");

    mocks.github.state.requests = [];
    await checkQuestsForUser(env, user.id);

    const establishedRows = await db
        .select({ id: schema.rewards.id })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "github_established"));
    expect(establishedRows).toHaveLength(0);
    expect(
        mocks.github.state.requests.some(
            (request) => request.path === `/user/${user.githubId}`,
        ),
    ).toBe(false);
});

test("a GitHub identity cannot be attached to a second account", async ({
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();

    await expect(
        db.insert(schema.user).values({
            id: "duplicate-github-user",
            name: "Duplicate GitHub User",
            email: "duplicate-github-user@example.com",
            emailVerified: false,
            createdAt: new Date(),
            updatedAt: new Date(),
            githubId: user.githubId,
            githubUsername: user.githubUsername,
        }),
    ).rejects.toThrow();
});

test("github public repo stars quest is coming_soon and never records", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    // The stars quest is built but launch-gated (state "coming_soon"), so the
    // group does not fetch public repos or record a reward. Flip state back to
    // "available" in github-profile.ts to re-enable granting.
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date().toISOString();
    mocks.github.state.repos = [
        { name: "core", size: 10, stargazers_count: 50 },
        { name: "docs", size: 5, stargazers_count: 50 },
    ];
    await mocks.enable("github", "tinybird");

    mocks.github.state.requests = [];
    await checkQuestsForUser(env, user.id);
    const rewards = await db
        .select({ id: schema.rewards.id })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "github_stars"));
    expect(rewards).toHaveLength(0);
    expect(
        mocks.github.state.requests.some((request) =>
            request.path.startsWith("/users/"),
        ),
    ).toBe(false);
});

test("quest check rewards every merged author without duplicating a legacy assignee", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");

    const issueNumber = 777;
    const issueQuestId = `github:issue:${issueNumber}`;
    const issueTitle = "Ship a focused fix";
    const secondAuthorGithubId = 987654;

    await db.insert(schema.user).values({
        id: "github-quest-second-author",
        name: "Second Author",
        email: "second-author@example.com",
        emailVerified: false,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        githubId: secondAuthorGithubId,
        githubUsername: "second-author",
        tierBalance: 0,
        packBalance: 0,
    });

    seedQuestIssue(mocks.github.state, {
        issueNumber,
        title: issueTitle,
        goal: "Merge the quest PR.",
        reward: 25,
        assigneeGithubId: secondAuthorGithubId,
        assigneeLogin: "second-author",
        completedByPrNumber: 888,
        completedByGithubId: user.githubId,
        completedByLogin: user.githubUsername,
    });
    const seededIssue = mocks.github.state.questIssues.find(
        (issue) => issue.number === issueNumber,
    );
    seededIssue?.closedByPullRequestsReferences?.push({
        number: 889,
        mergedAt: "2026-11-07T00:00:00Z",
        author: { databaseId: secondAuthorGithubId },
    });
    mocks.github.state.mergedPullRequests.push({
        number: 889,
        authorLogin: "second-author",
        authorId: secondAuthorGithubId,
        mergedAt: "2026-11-07T00:00:00Z",
        closingIssues: [issueNumber],
    });

    // The migration gives an existing winner the same per-author key that new
    // checks produce, so the normal unique constraint prevents a second reward.
    const migratedRewardKey = `quest:${issueQuestId}:github:${secondAuthorGithubId}`;
    await db.insert(schema.rewards).values({
        id: migratedRewardKey,
        idempotencyKey: migratedRewardKey,
        userId: "github-quest-second-author",
        questId: issueQuestId,
        title: issueTitle,
        pollenAmount: 25,
        balanceBucket: "tier",
        earnedAt: new Date(),
    });

    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, "github-quest-second-author");

    // Recording does not credit either balance; credit moves only when claimed.
    const [balance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(balance?.tierBalance).toBeCloseTo(user.tierBalance ?? 0);
    const [secondAuthorBalance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.githubId, secondAuthorGithubId));
    expect(secondAuthorBalance?.tierBalance).toBeCloseTo(0);

    const rewards = await db
        .select({
            idempotencyKey: schema.rewards.idempotencyKey,
            questId: schema.rewards.questId,
            title: schema.rewards.title,
            pollenAmount: schema.rewards.pollenAmount,
            balanceBucket: schema.rewards.balanceBucket,
            userId: schema.rewards.userId,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, issueQuestId));

    expect(rewards).toHaveLength(2);
    expect(rewards).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
                idempotencyKey: migratedRewardKey,
                userId: "github-quest-second-author",
            }),
            expect.objectContaining({
                idempotencyKey: `quest:${issueQuestId}:github:${user.githubId}`,
                userId: user.id,
                title: issueTitle,
                pollenAmount: 25,
                balanceBucket: "tier",
            }),
        ]),
    );
});

// Regression guard: each issue keeps its own quest id, and each author gets a
// per-user key under that issue.
test("two lazy GitHub issue bounties each record independently", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");

    const secondGithubId = 424242;
    await db.insert(schema.user).values({
        id: "community-issue-second-user",
        name: "Second Dev",
        email: "second-dev@example.com",
        emailVerified: false,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        githubId: secondGithubId,
        githubUsername: "second-dev",
        tierBalance: 0,
        packBalance: 0,
    });

    const issues = [
        {
            issueNumber: 901,
            authorGithubId: user.githubId,
            authorLogin: user.githubUsername,
            reward: 10,
        },
        {
            issueNumber: 902,
            authorGithubId: secondGithubId,
            authorLogin: "second-dev",
            reward: 25,
        },
    ];
    for (const issue of issues) {
        seedQuestIssue(mocks.github.state, {
            issueNumber: issue.issueNumber,
            title: `Community bounty #${issue.issueNumber}`,
            goal: "Merge the linked PR.",
            reward: issue.reward,
            completedByPrNumber: issue.issueNumber + 1000,
            completedByGithubId: issue.authorGithubId,
            completedByLogin: issue.authorLogin,
        });
    }

    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, "community-issue-second-user");

    // Each issue keys by its own PK, so two DISTINCT rewards land — not one. The
    // reward's questId snapshots the per-issue quest id (NOT the shared column),
    // so the two rewards carry github:issue:901 / :902 and key independently.
    const rewards = await db
        .select({
            idempotencyKey: schema.rewards.idempotencyKey,
            userId: schema.rewards.userId,
            pollenAmount: schema.rewards.pollenAmount,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.balanceBucket, "tier"));

    // Assert on the ISSUE rewards specifically (not total balance), so any
    // unrelated quest that happens to also reward these users never breaks this
    // guard (it scopes the assertion to the github:issue:* rewards under test).
    const issueRewards = rewards.filter((g) =>
        g.idempotencyKey.startsWith("quest:github:issue:"),
    );
    expect(issueRewards).toHaveLength(2);
    expect(issueRewards.map((g) => g.idempotencyKey).sort()).toEqual([
        `quest:github:issue:901:github:${user.githubId}`,
        `quest:github:issue:902:github:${secondGithubId}`,
    ]);
    // Both PR authors have their own issue's reward (901→user, 902→other).
    expect(
        issueRewards.find((g) => g.userId === user.id)?.pollenAmount,
    ).toBeCloseTo(10);
    expect(
        issueRewards.find((g) => g.userId === "community-issue-second-user")
            ?.pollenAmount,
    ).toBeCloseTo(25);
});

// Regression guard: the label query reads 100 issues per page, so a
// bounty ranked past the first page must still be loaded and rewarded.
test("issue bounties beyond the first 100 quest issues still record", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");

    for (let issueNumber = 2000; issueNumber < 2100; issueNumber++) {
        seedQuestIssue(mocks.github.state, {
            issueNumber,
            title: `Open bounty #${issueNumber}`,
            goal: "Merge a focused PR.",
            reward: 3,
        });
    }
    seedQuestIssue(mocks.github.state, {
        issueNumber: 1999,
        title: "Bounty on the second page",
        goal: "Merge the linked PR.",
        reward: 10,
        completedByPrNumber: 3999,
        completedByGithubId: user.githubId,
        completedByLogin: user.githubUsername,
    });

    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ idempotencyKey: schema.rewards.idempotencyKey })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "github:issue:1999"));
    expect(rewards.map((reward) => reward.idempotencyKey)).toEqual([
        `quest:github:issue:1999:github:${user.githubId}`,
    ]);
});

// An approved app submission closes a quest through the bot's catalog PR, which
// credits the submitter as commit co-author. Co-authors on other PRs earn nothing,
// even when a GitHub user with the bot's login opens one on a catalog branch.
// Catalog PRs merged before the start date pay too.
test("app-publish catalog PRs pay the co-authoring submitter; other PRs pay only their author", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    if (user.githubId === null) throw new Error("Expected fixture GitHub id");
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");

    const coAuthorGithubId = 515151;
    await db.insert(schema.user).values({
        id: "quest-co-author",
        name: "Co Author",
        email: "co-author@example.com",
        emailVerified: false,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        githubId: coAuthorGithubId,
        githubUsername: "co-author",
        tierBalance: 0,
        packBalance: 0,
    });

    const mergedAt = "2026-11-06T00:00:00Z";
    mocks.github.state.commitAuthors = {
        5001: [247793354, user.githubId],
        5002: [616161, coAuthorGithubId],
        5003: [247793354, user.githubId],
        5004: [247793354, user.githubId],
        5005: [247793354, user.githubId],
    };
    for (const [issueNumber, reward, pr] of [
        [
            931,
            10,
            {
                number: 5001,
                mergedAt,
                headRefName: "auto/app-4001-123-1",
                author: { __typename: "Bot", login: "pollinations-ai" },
            },
        ],
        [
            932,
            10,
            {
                number: 5002,
                mergedAt,
                headRefName: "auto/app-4002-123-1",
                author: {
                    __typename: "User",
                    login: "pollinations-ai",
                    databaseId: 616161,
                },
            },
        ],
        [
            933,
            10,
            {
                number: 5003,
                mergedAt: "2026-11-04T23:59:59Z",
                headRefName: "auto/app-4003-123-1",
                author: { __typename: "Bot", login: "pollinations-ai" },
            },
        ],
        // A quest without a reward label pays an app submission 5.
        [
            934,
            null,
            {
                number: 5004,
                mergedAt,
                headRefName: "auto/app-4004-123-1",
                author: { __typename: "Bot", login: "pollinations-ai" },
            },
        ],
        // From the 16 Dec cutoff a bounty below Solid pays Solid, 3.
        [
            935,
            1,
            {
                number: 5005,
                mergedAt: "2026-12-16T12:00:00Z",
                headRefName: "auto/app-4005-123-1",
                author: { __typename: "Bot", login: "pollinations-ai" },
            },
        ],
    ] as const) {
        seedQuestIssue(mocks.github.state, {
            issueNumber,
            title: `Plug-in quest #${issueNumber}`,
            goal: "Publish the plug-in.",
            reward,
            closed: true,
        });
        const issue = mocks.github.state.questIssues.at(-1);
        // The merge actually closed the quest: a close event exists.
        if (issue) {
            issue.closedByPullRequestsReferences = [pr];
            issue.closedByPrs = [pr.number];
        }
    }

    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, "quest-co-author");

    const rewards = await db
        .select({
            idempotencyKey: schema.rewards.idempotencyKey,
            userId: schema.rewards.userId,
            pollenAmount: schema.rewards.pollenAmount,
        })
        .from(schema.rewards)
        .where(
            inArray(schema.rewards.questId, [
                "github:issue:931",
                "github:issue:932",
                "github:issue:933",
                "github:issue:934",
                "github:issue:935",
            ]),
        );
    expect(rewards.map(({ idempotencyKey }) => idempotencyKey).sort()).toEqual([
        `quest:github:issue:931:github:${user.githubId}`,
        `quest:github:issue:933:github:${user.githubId}`,
        `quest:github:issue:934:github:${user.githubId}`,
        `quest:github:issue:935:github:${user.githubId}`,
    ]);
    expect(
        rewards.find(({ idempotencyKey }) =>
            idempotencyKey.startsWith("quest:github:issue:935:"),
        )?.pollenAmount,
    ).toBe(3);
});

test("one GitHub request looks up the commit authors of every app-publish PR", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    if (user.githubId === null) throw new Error("Expected fixture GitHub id");
    mocks.github.state.user.created_at = new Date().toISOString();
    await mocks.enable("github", "tinybird");

    mocks.github.state.commitAuthors = {
        5011: [247793354, user.githubId],
        5012: [247793354, 717171],
    };
    for (const [issueNumber, prNumber] of [
        [941, 5011],
        [942, 5012],
    ]) {
        seedQuestIssue(mocks.github.state, {
            issueNumber,
            title: `Plug-in quest #${issueNumber}`,
            goal: "Publish the plug-in.",
            reward: 10,
            closed: true,
        });
        const issue = mocks.github.state.questIssues.at(-1);
        if (issue) {
            issue.closedByPullRequestsReferences = [
                {
                    number: prNumber,
                    mergedAt: "2026-11-06T00:00:00Z",
                    headRefName: `auto/app-${prNumber}-123-1`,
                    author: { __typename: "Bot", login: "pollinations-ai" },
                },
            ];
            // The merge actually closed the quest: a close event exists.
            issue.closedByPrs = [prNumber];
        }
    }

    await env.KV.delete("quests:catalog:v33");
    mocks.github.state.requests = [];
    const response = await SELF.fetch(
        "http://localhost:3000/api/quests/catalog",
    );
    expect(response.status).toBe(200);
    // One label issues page plus one commit-author lookup for both PRs.
    expect(
        mocks.github.state.requests.filter(({ path }) => path === "/graphql"),
    ).toHaveLength(2);

    await checkQuestsForUser(env, user.id);
    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(
            inArray(schema.rewards.questId, [
                "github:issue:941",
                "github:issue:942",
            ]),
        );
    expect(rewards).toEqual([{ questId: "github:issue:941" }]);
});

test("reporters earn 2 credits per issue fixed since the 90-day cutoff, 1 if fixed from the 16 Dec 2026 cutoff or its category, including converted quests", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    const afterLaunch = "2026-09-24T12:00:00Z";
    const excludedTitles: Record<number, string> = {
        9107: "[Community Publisher Access]: Example",
        9109: "[App Submission]: Example",
        9110: "[Project Submission]: Example",
        9111: "[QUEST]: Example",
    };
    const issues = [
        { number: 9101, labels: [], mergedAt: afterLaunch },
        { number: 9102, labels: [{ name: "BUG" }], mergedAt: afterLaunch },
        { number: 9103, labels: [], mergedAt: "2026-06-25T19:45:45Z" },
        {
            number: 9104,
            labels: [{ name: "APP-SUBMISSION" }],
            mergedAt: afterLaunch,
        },
        {
            number: 9105,
            labels: [{ name: "QUEST" }],
            mergedAt: afterLaunch,
        },
        { number: 9106, labels: [], mergedAt: null },
        { number: 9107, labels: [], mergedAt: afterLaunch },
        { number: 9108, labels: [], mergedAt: "2026-06-25T19:45:46Z" },
        { number: 9109, labels: [], mergedAt: afterLaunch },
        { number: 9110, labels: [], mergedAt: afterLaunch },
        { number: 9111, labels: [], mergedAt: afterLaunch },
        { number: 9112, labels: [], mergedAt: null },
        { number: 9113, labels: [], mergedAt: null },
        // Fixed from the cutoff, so it earns the lower amount.
        { number: 9114, labels: [], mergedAt: "2026-12-16T11:13:50Z" },
        // Exact reward-N labels no longer count.
        {
            number: 9115,
            labels: [{ name: "reward-0.5" }],
            mergedAt: afterLaunch,
        },
        {
            number: 9116,
            labels: [{ name: "QUEST" }, { name: "reward-10" }],
            mergedAt: afterLaunch,
        },
        // From the cutoff a category label sets the amount; reward-solid is
        // the default.
        {
            number: 9117,
            labels: [{ name: "reward-major" }],
            mergedAt: "2026-12-16T12:00:00Z",
        },
        {
            number: 9118,
            labels: [{ name: "reward-helpful" }],
            mergedAt: "2026-12-16T12:00:00Z",
        },
        {
            number: 9119,
            labels: [{ name: "reward-solid" }],
            mergedAt: "2026-12-16T12:00:00Z",
        },
        {
            number: 9120,
            labels: [{ name: "reward-major" }, { name: "reward-3" }],
            mergedAt: "2026-12-16T12:00:00Z",
        },
        // A quest's category is its PR bounty, not the report's reward.
        {
            number: 9122,
            labels: [{ name: "QUEST" }, { name: "reward-major" }],
            mergedAt: "2026-12-16T12:00:00Z",
        },
        // Fixed before the cutoff, a category label changes nothing.
        {
            number: 9121,
            labels: [{ name: "reward-major" }],
            mergedAt: afterLaunch,
        },
    ];
    for (const issue of issues) {
        mocks.github.state.questIssues.push({
            number: issue.number,
            state: "closed",
            title: excludedTitles[issue.number] ?? `Issue ${issue.number}`,
            html_url: `https://github.com/pollinations/pollinations/issues/${issue.number}`,
            body: "A useful issue report",
            created_at: "2026-06-20T00:00:00Z",
            updated_at: afterLaunch,
            closed_at: afterLaunch,
            user: {
                login: user.githubUsername ?? "",
                databaseId: user.githubId,
            },
            labels: issue.labels,
            closedByPullRequestsReferences: [
                {
                    number: issue.number + 1000,
                    mergedAt: issue.mergedAt,
                    author: { databaseId: 999999 },
                },
            ],
            crossReferencedPullRequests:
                issue.number === 9112 || issue.number === 9113
                    ? [
                          {
                              mergedAt: afterLaunch,
                              willCloseTarget: issue.number === 9112,
                          },
                      ]
                    : [],
        });
    }

    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({
            id: schema.rewards.id,
            idempotencyKey: schema.rewards.idempotencyKey,
            pollenAmount: schema.rewards.pollenAmount,
            balanceBucket: schema.rewards.balanceBucket,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    const reportRewards = rewards.filter((reward) =>
        reward.idempotencyKey.startsWith("quest:github:reported_issue:"),
    );
    expect(reportRewards.map((reward) => reward.idempotencyKey).sort()).toEqual(
        [
            `quest:github:reported_issue:9101:github:${user.githubId}`,
            `quest:github:reported_issue:9102:github:${user.githubId}`,
            `quest:github:reported_issue:9105:github:${user.githubId}`,
            `quest:github:reported_issue:9108:github:${user.githubId}`,
            `quest:github:reported_issue:9111:github:${user.githubId}`,
            `quest:github:reported_issue:9112:github:${user.githubId}`,
            `quest:github:reported_issue:9114:github:${user.githubId}`,
            `quest:github:reported_issue:9115:github:${user.githubId}`,
            `quest:github:reported_issue:9116:github:${user.githubId}`,
            `quest:github:reported_issue:9117:github:${user.githubId}`,
            `quest:github:reported_issue:9118:github:${user.githubId}`,
            `quest:github:reported_issue:9119:github:${user.githubId}`,
            `quest:github:reported_issue:9120:github:${user.githubId}`,
            `quest:github:reported_issue:9121:github:${user.githubId}`,
            `quest:github:reported_issue:9122:github:${user.githubId}`,
        ],
    );
    expect(
        reportRewards
            .map((reward) => reward.pollenAmount)
            .sort((a, b) => a - b),
    ).toEqual([0.25, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 7, 7]);
    expect(
        reportRewards.every((reward) => reward.balanceBucket === "tier"),
    ).toBe(true);

    for (const reward of reportRewards) {
        expect(
            (await claimReward(db, { rewardId: reward.id, userId: user.id }))
                .claimed,
        ).toBe(true);
    }
    const [balance] = await db
        .select({ tierBalance: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, user.id));
    expect(balance?.tierBalance).toBeCloseTo((user.tierBalance ?? 0) + 35.25);
});

test("every issue a merged PR closes pays, self-fixes too; fixes elsewhere or before the report pay nothing", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    const closers = {
        own: { number: 9300, author: { databaseId: user.githubId } },
        other: { number: 9301, author: { databaseId: 999999 } },
    };
    const issues = [
        // One own PR closes three of the user's issues: all three pay.
        { number: 9201, closer: closers.own },
        { number: 9202, closer: closers.own },
        { number: 9203, closer: closers.own },
        // Someone else's PR closes two: both pay.
        { number: 9204, closer: closers.other },
        { number: 9205, closer: closers.other },
        // Merged before the issue was opened, or into another repository.
        {
            number: 9206,
            closer: { ...closers.other, mergedAt: "2026-09-20T00:00:00Z" },
        },
        {
            number: 9207,
            closer: { ...closers.other, repository: "someone/fork" },
        },
    ];
    for (const issue of issues) {
        mocks.github.state.questIssues.push({
            number: issue.number,
            state: "closed",
            title: `Issue ${issue.number}`,
            html_url: `https://github.com/pollinations/pollinations/issues/${issue.number}`,
            body: "A useful issue report",
            created_at: "2026-09-22T00:00:00Z",
            updated_at: "2026-09-24T12:00:00Z",
            closed_at: "2026-09-24T12:00:00Z",
            user: {
                login: user.githubUsername ?? "",
                databaseId: user.githubId,
            },
            labels: [],
            closedByPullRequestsReferences: [
                { mergedAt: "2026-09-24T12:00:00Z", ...issue.closer },
            ],
        });
    }

    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, user.id);

    const rewards = await db
        .select({ questId: schema.rewards.questId })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, user.id));
    expect(
        rewards
            .map((reward) => reward.questId)
            .filter((id) => id.startsWith("github:reported_issue:"))
            .sort(),
    ).toEqual([
        "github:reported_issue:9201",
        "github:reported_issue:9202",
        "github:reported_issue:9203",
        "github:reported_issue:9204",
        "github:reported_issue:9205",
    ]);
});

// The user's PR and quest bounty rewards after a quest check.
async function checkPrRewards(userId: string, prefix?: string) {
    await checkQuestsForUser(env, userId);
    const rewards = await drizzle(env.DB, { schema })
        .select({
            questId: schema.rewards.questId,
            pollenAmount: schema.rewards.pollenAmount,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.userId, userId));
    return rewards
        .filter((reward) =>
            prefix
                ? reward.questId.startsWith(prefix)
                : reward.questId.includes("merged_pr") ||
                  reward.questId.startsWith("github:issue:"),
        )
        .sort((a, b) => a.questId.localeCompare(b.questId));
}

test("a merged PR pays the highest bounty it closes, else 5; from the 16 Dec 2026 cutoff the higher of that bounty and its category; items that had a reward-N label keep its amount", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    const login = user.githubUsername ?? "";

    for (const [issueNumber, reward] of [
        [9400, 10],
        [9401, 3],
        [9402, 25],
        [9403, 10],
        [9404, null],
        [9406, 0.5],
        [9407, 25],
        // A closed quest whose reward-15 label is in the snapshot.
        [20024, null],
    ] as const) {
        seedQuestIssue(mocks.github.state, {
            issueNumber,
            title: `Quest ${issueNumber}`,
            goal: "Build it.",
            reward,
        });
    }
    // Exact reward-N labels no longer count.
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9404)
        ?.labels?.push({ name: "reward-100" });
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9401)
        ?.labels?.push({ name: "reward-1" });
    const pr = (number: number, rest: object = {}) => ({
        number,
        authorLogin: login,
        mergedAt: "2026-11-06T00:00:00Z",
        ...rest,
    });
    mocks.github.state.mergedPullRequests.push(
        pr(9501, { mergedAt: "2026-11-05T00:00:00Z" }),
        pr(9502, { labels: ["reward-15", "BUG"] }),
        pr(9520, { closingIssues: [20024] }),
        pr(9503, { closingIssues: [9400] }),
        // The same quest pays its author once.
        pr(9507, { closingIssues: [9400] }),
        pr(9505, { closingIssues: [9401, 9402] }),
        pr(9506, { labels: ["reward-50"], closingIssues: [9403] }),
        // A quest without a reward label pays 5, still under the quest's id.
        // Its later post-cutoff PR, listed first, doesn't lower that.
        pr(9514, { closingIssues: [9404], mergedAt: "2026-12-16T12:00:00Z" }),
        pr(9508, { closingIssues: [9404] }),
        pr(9504, { base: "production" }),
        // The merge date sets the default: claimable before the cutoff keeps 5.
        pr(9511, { mergedAt: "2026-12-16T11:13:49Z" }),
        pr(9512, { mergedAt: "2026-12-16T11:13:50Z" }),
        // From the cutoff: the category, or the quest's bounty when higher.
        // Earlier merges ignore the category.
        pr(9515, {
            labels: ["reward-substantial"],
            closingIssues: [9406],
            mergedAt: "2026-12-16T12:00:00Z",
        }),
        pr(9519, {
            labels: ["reward-helpful"],
            closingIssues: [9407],
            mergedAt: "2026-12-16T12:00:00Z",
        }),
        pr(9516, {
            labels: ["reward-helpful"],
            mergedAt: "2026-12-16T12:00:00Z",
        }),
        pr(9517, { labels: ["reward-major"] }),
        pr(9518, {
            labels: ["reward-major", "reward-3"],
            mergedAt: "2026-12-16T12:00:00Z",
        }),
        // Its reward-1 label is in the snapshot: 1, not Solid's 3.
        pr(23092, { mergedAt: "2026-12-16T13:56:52Z" }),
    );
    // Each merge closed the quest issues its body referenced while they were
    // open: GitHub recorded a close event for every one of them.
    for (const [issueNumber, prNumber] of [
        [9400, 9503],
        [9400, 9507],
        [9401, 9505],
        [9402, 9505],
        [9403, 9506],
        [9404, 9514],
        [9404, 9508],
    ] as const) {
        mocks.github.state.questIssues
            .find((issue) => issue.number === issueNumber)
            ?.closedByPrs?.push(prNumber);
    }

    const prRewards = () => checkPrRewards(user.id);
    const paid = [
        { questId: "github:issue:20024", pollenAmount: 15 },
        { questId: "github:issue:9400", pollenAmount: 10 },
        { questId: "github:issue:9402", pollenAmount: 25 },
        { questId: "github:issue:9403", pollenAmount: 10 },
        { questId: "github:issue:9404", pollenAmount: 5 },
        { questId: "github:issue:9406", pollenAmount: 10 },
        { questId: "github:issue:9407", pollenAmount: 25 },
        { questId: "github:merged_pr:23092", pollenAmount: 1 },
        { questId: "github:merged_pr:9501", pollenAmount: 5 },
        { questId: "github:merged_pr:9502", pollenAmount: 5 },
        { questId: "github:merged_pr:9511", pollenAmount: 5 },
        { questId: "github:merged_pr:9512", pollenAmount: 3 },
        { questId: "github:merged_pr:9516", pollenAmount: 0.5 },
        { questId: "github:merged_pr:9517", pollenAmount: 5 },
        { questId: "github:merged_pr:9518", pollenAmount: 25 },
    ];
    expect(await prRewards()).toEqual(paid);

    // A label added after the payout changes nothing. A PR merged before the
    // start date earns the one-time reward, and the quest it closed pays its
    // label.
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9404)
        ?.labels?.push({ name: "reward-major" });
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9401)
        ?.closedByPullRequestsReferences?.push({
            number: 9500,
            mergedAt: "2026-11-01T00:00:00Z",
            author: { databaseId: user.githubId },
        });
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9401)
        ?.closedByPrs?.push(9500);
    // Early PRs into a fork or another branch can close a quest but earn nothing.
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9405,
        title: "Quest 9405",
        goal: "Build it.",
        reward: 10,
        closed: true,
    });
    const quest9405 = mocks.github.state.questIssues.at(-1);
    if (quest9405)
        quest9405.closedByPullRequestsReferences = [
            { repository: "someone/fork", number: 9509 },
            { baseRefName: "feat/x", number: 9510 },
        ].map((closer) => ({
            ...closer,
            mergedAt: "2026-11-01T00:00:00Z",
            author: { databaseId: user.githubId },
        }));
    await env.KV.delete("quests:github-issues:v3");
    mocks.github.state.mergedPullRequests.push(
        pr(9500, { mergedAt: "2026-11-01T00:00:00Z", closingIssues: [9401] }),
    );
    expect(await prRewards()).toEqual([
        ...paid.slice(0, 2),
        { questId: "github:issue:9401", pollenAmount: 3 },
        ...paid.slice(2),
        { questId: "merged_pr", pollenAmount: 5 },
    ]);
});

test("a maintainer's merged PR pays the contributors it credits as co-authors", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    if (user.githubId === null) throw new Error("Expected fixture GitHub id");
    await mocks.enable("github", "tinybird");
    const coAuthors = [
        { login: user.githubUsername ?? "", databaseId: user.githubId },
    ];
    const pr = (number: number, rest: object = {}) => ({
        number,
        authorLogin: "maintainer",
        authorId: 777,
        authorAssociation: "MEMBER",
        mergedAt: "2026-11-06T00:00:00Z",
        coAuthors,
        ...rest,
    });
    mocks.github.state.mergedPullRequests.push(
        pr(9601, {
            labels: ["reward-substantial"],
            mergedAt: "2026-12-16T12:00:00Z",
        }),
        pr(9602),
        // Only maintainers' PRs, merged into main since the start date, pay.
        pr(9603, { authorAssociation: "CONTRIBUTOR" }),
        pr(9604, { mergedAt: "2026-11-04T23:59:59Z" }),
        pr(9605, { base: "production" }),
        // Co-authors already paid by hand.
        pr(9607, { labels: ["CO-AUTHORS-PAID"] }),
        // The login matches, but the commit names another GitHub account.
        pr(9606, {
            coAuthors: [{ login: coAuthors[0].login, databaseId: 888 }],
        }),
    );

    const paid = [
        { questId: "github:merged_pr:9601", pollenAmount: 10 },
        { questId: "github:merged_pr:9602", pollenAmount: 5 },
    ];
    expect(await checkPrRewards(user.id)).toEqual(paid);
    expect(await checkPrRewards(user.id)).toEqual(paid);
});

test("a published security advisory pays each credited finder by its severity, once", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    const githubId = user.githubId;
    if (githubId === null) throw new Error("Expected fixture GitHub id");
    await mocks.enable("github", "tinybird");
    const advisory = (
        ghsa_id: string,
        severity: string | null,
        rest: object = {},
    ) => ({
        ghsa_id,
        state: "published" as const,
        severity,
        published_at: "2026-12-16T14:00:00Z",
        credits: [{ id: githubId, type: "finder", state: "accepted" }],
        ...rest,
    });
    mocks.github.state.advisories.push(
        advisory("GHSA-aaaa-aaaa-aaaa", "medium"),
        advisory("GHSA-dddd-dddd-dddd", "low"),
        advisory("GHSA-bbbb-bbbb-bbbb", "critical", {
            credits: [{ id: githubId, type: "reporter", state: "accepted" }],
        }),
        advisory("GHSA-eeee-eeee-eeee", "high"),
        // Published before the new amounts: the old ones, whenever claimed.
        advisory("GHSA-jjjj-jjjj-jjjj", "medium", {
            published_at: "2026-12-16T13:59:59Z",
        }),
        advisory("GHSA-kkkk-kkkk-kkkk", "critical", {
            published_at: "2026-12-14T23:36:00Z",
        }),
        // No severity pays as low.
        advisory("GHSA-ffff-ffff-ffff", null),
        // Unpublished, someone else's, a pending credit,
        // or a credit for fixing it: nothing.
        advisory("GHSA-cccc-cccc-cccc", "high", { state: "triage" }),
        advisory("GHSA-gggg-gggg-gggg", "high", {
            credits: [{ id: 888, type: "finder", state: "accepted" }],
        }),
        advisory("GHSA-hhhh-hhhh-hhhh", "high", {
            credits: [{ id: githubId, type: "finder", state: "pending" }],
        }),
        advisory("GHSA-iiii-iiii-iiii", "high", {
            credits: [
                {
                    id: githubId,
                    type: "remediation_developer",
                    state: "accepted",
                },
            ],
        }),
    );

    const advisoryRewards = () => checkPrRewards(user.id, "github:advisory:");
    const paid = [
        { questId: "github:advisory:GHSA-aaaa-aaaa-aaaa", pollenAmount: 7 },
        { questId: "github:advisory:GHSA-bbbb-bbbb-bbbb", pollenAmount: 30 },
        { questId: "github:advisory:GHSA-dddd-dddd-dddd", pollenAmount: 2 },
        { questId: "github:advisory:GHSA-eeee-eeee-eeee", pollenAmount: 15 },
        { questId: "github:advisory:GHSA-ffff-ffff-ffff", pollenAmount: 2 },
        { questId: "github:advisory:GHSA-jjjj-jjjj-jjjj", pollenAmount: 10 },
        { questId: "github:advisory:GHSA-kkkk-kkkk-kkkk", pollenAmount: 25 },
    ];
    expect(await advisoryRewards()).toEqual(paid);

    // A severity changed after payout pays nothing more.
    const first = mocks.github.state.advisories[0];
    if (first) first.severity = "critical";
    expect(await advisoryRewards()).toEqual(paid);

    // A credit accepted after publication pays on the next check.
    const pending = mocks.github.state.advisories.find(
        (advisory) => advisory.ghsa_id === "GHSA-hhhh-hhhh-hhhh",
    );
    if (pending) pending.credits[0].state = "accepted";
    expect(await advisoryRewards()).toEqual([
        ...paid.slice(0, 5),
        { questId: "github:advisory:GHSA-hhhh-hhhh-hhhh", pollenAmount: 15 },
        ...paid.slice(5),
    ]);
});

test("a merged PR pays once, whatever changes after it paid", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    // Before this change deployed, Enter paid the first PR the one-time reward.
    const firstPrKey = `quest:merged_pr:github:${user.githubId}`;
    await drizzle(env.DB, { schema }).insert(schema.rewards).values({
        id: firstPrKey,
        idempotencyKey: firstPrKey,
        userId: user.id,
        questId: "merged_pr",
        title: "Contribute a pull request",
        pollenAmount: 5,
        balanceBucket: "tier",
        earnedAt: new Date(),
    });
    for (const [issueNumber, reward] of [
        [9700, 10],
        [9701, 25],
    ] as const) {
        seedQuestIssue(mocks.github.state, {
            issueNumber,
            title: `Quest ${issueNumber}`,
            goal: "Build it.",
            reward,
        });
    }
    const pr = (number: number, mergedAt: string, rest: object = {}) => ({
        number,
        authorLogin: user.githubUsername ?? "",
        mergedAt,
        ...rest,
    });
    mocks.github.state.mergedPullRequests.push(
        pr(9800, "2026-11-06T00:00:00Z", { labels: ["reward-50"] }),
        pr(9801, "2026-11-06T01:00:00Z", { closingIssues: [9700, 9701] }),
        pr(9802, "2026-11-06T02:00:00Z", { closingIssues: [9702] }),
        // Another repository's issue that shares a quest's number.
        pr(9803, "2026-11-06T03:00:00Z", {
            closingIssues: [{ number: 9700, repository: "someone/else" }],
        }),
    );
    // The merge closed both quest issues its body referenced.
    for (const [issueNumber, prNumber] of [
        [9700, 9801],
        [9701, 9801],
        [9702, 9802],
    ] as const) {
        mocks.github.state.questIssues
            .find((issue) => issue.number === issueNumber)
            ?.closedByPrs?.push(prNumber);
    }
    // The first PR, 9800, already earned the one-time reward.
    const paid = [
        { questId: "github:issue:9701", pollenAmount: 25 },
        { questId: "github:merged_pr:9802", pollenAmount: 5 },
        { questId: "github:merged_pr:9803", pollenAmount: 5 },
        { questId: "merged_pr", pollenAmount: 5 },
    ];
    expect(await checkPrRewards(user.id)).toEqual(paid);

    // An older PR merges later, the other quest's label rises above the paid
    // one, and the issue a paid PR closed becomes a quest: only the new PR pays.
    mocks.github.state.mergedPullRequests.push(
        pr(9799, "2026-11-07T00:00:00Z"),
    );
    mocks.github.state.questIssues
        .find((issue) => issue.number === 9700)
        ?.labels?.push({ name: "reward-50" });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9702,
        title: "Quest 9702",
        goal: "Build it.",
        reward: 10,
    });
    await env.KV.delete("quests:github-issues:v3");
    const repaid = [
        paid[0],
        { questId: "github:merged_pr:9799", pollenAmount: 5 },
        ...paid.slice(1),
    ];
    expect(await checkPrRewards(user.id)).toEqual(repaid);

    // The quest-paid PR later closes another open quest, then none at all.
    const questPr = mocks.github.state.mergedPullRequests.find(
        (merged) => merged.number === 9801,
    );
    expect(questPr).toBeDefined();
    for (const closingIssues of [[9700], []]) {
        if (questPr) questPr.closingIssues = closingIssues;
        expect(await checkPrRewards(user.id)).toEqual(repaid);
    }
});

test("a closing reference edited into a merged PR after the merge never claims the bounty", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    const login = user.githubUsername ?? "";

    // A single-winner bounty and a multi-winner per-PR bounty.
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9750,
        title: "Quest 9750",
        goal: "Build it.",
        reward: 25,
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9752,
        title: "Quest 9752",
        goal: "**This quest can have several winners:** every merged PR that adds a distinct improvement earns the reward.",
        reward: 10,
    });

    // Two merged PRs that closed nothing at merge time: plain fixes.
    mocks.github.state.mergedPullRequests.push(
        { number: 9901, authorLogin: login, mergedAt: "2026-11-06T00:00:00Z" },
        { number: 9903, authorLogin: login, mergedAt: "2026-11-06T00:30:00Z" },
    );
    // The author edits each merged PR's body to add a closing reference.
    // GitHub re-parses the body — the references appear — but no close event
    // exists: the quest issue was never closed by these merges.
    for (const [prNumber, closingIssues] of [
        [9901, [9750]],
        [9903, [9752]],
    ] as const) {
        const edited = mocks.github.state.mergedPullRequests.find(
            (merged) => merged.number === prNumber,
        );
        expect(edited).toBeDefined();
        if (edited) edited.closingIssues = [...closingIssues];
    }

    // Control: a merge that really closed the single-winner quest pays its
    // bounty, and a merged PR of the multi-winner quest that really closed it
    // pays the per-PR bounty.
    mocks.github.state.mergedPullRequests.push(
        {
            number: 9902,
            authorLogin: login,
            mergedAt: "2026-11-06T01:00:00Z",
            closingIssues: [9750],
        },
        {
            number: 9904,
            authorLogin: login,
            mergedAt: "2026-11-06T01:30:00Z",
            closingIssues: [9752],
        },
    );
    for (const [issueNumber, prNumber] of [
        [9750, 9902],
        [9752, 9904],
    ] as const) {
        mocks.github.state.questIssues
            .find((issue) => issue.number === issueNumber)
            ?.closedByPrs?.push(prNumber);
    }

    // The injected references pay only the merged-PR default; the genuine
    // closes collect the bounties.
    expect(await checkPrRewards(user.id)).toEqual([
        { questId: "github:issue:9750", pollenAmount: 25 },
        { questId: "github:merged_pr:9901", pollenAmount: 5 },
        { questId: "github:merged_pr:9903", pollenAmount: 5 },
        { questId: "github:merged_pr:9904", pollenAmount: 10 },
    ]);
});

test("a reference edited into an older merged PR cannot claim a closed quest's bounty either", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    seedQuestIssue(mocks.github.state, {
        issueNumber: 9760,
        title: "Quest 9760",
        goal: "Build it.",
        reward: 25,
        closed: true,
    });
    const quest = mocks.github.state.questIssues.at(-1);
    if (quest) {
        // GitHub re-parses the older PR's body: the reference shows up in the
        // direct-closers list, but no close event ever existed.
        quest.closedByPullRequestsReferences = [
            {
                number: 9805,
                mergedAt: "2026-10-01T00:00:00Z",
                author: { databaseId: user.githubId },
            },
        ];
        quest.closedByPrs = [];
    }
    // The author's pre-cutoff PR, merged long before the reward system, gets
    // its body edited to add "Closes #9760".
    mocks.github.state.mergedPullRequests.push({
        number: 9805,
        authorLogin: user.githubUsername ?? "",
        authorId: user.githubId ?? undefined,
        mergedAt: "2026-10-01T00:00:00Z",
        closingIssues: [9760],
    });

    // No issue bounty and no per-PR backfill is recorded: only the one-time
    // reward every pre-cutoff author earns for their earlier merged PR.
    expect(await checkPrRewards(user.id)).toEqual([
        { questId: "merged_pr", pollenAmount: 5 },
    ]);
});

test("per-PR quest bounties backfill only unpaid merges and preserve manual credits", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");
    const db = drizzle(env.DB, { schema });
    const login = user.githubUsername ?? "";
    const marker =
        "**This quest can have several winners:** every merged PR that adds a distinct improvement earns the reward.";
    seedQuestIssue(mocks.github.state, {
        issueNumber: 16856,
        title: "Agent discovery",
        goal: marker,
        // Its reward-5 label is in the snapshot.
        reward: null,
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 15054,
        title: "Agent challenge",
        goal: "Ideas can differ a lot, so we may accept several: every merged agent earns the full reward.",
        reward: 10,
        completedByPrNumber: 17441,
        completedByGithubId: user.githubId,
        updatedAt: new Date("2026-10-20T12:00:00Z"),
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9405,
        title: "Contributor-authored quest",
        goal: marker,
        reward: 10,
    });
    const contributorQuest = mocks.github.state.questIssues.at(-1);
    if (contributorQuest) contributorQuest.authorAssociation = "CONTRIBUTOR";

    // An older PR that closes two quests can already be covered by the
    // ordinary issue's reward.
    const earlyMerge = new Date("2026-10-21T12:00:00Z");
    const historic = mocks.github.state.questIssues.find(
        (issue) => issue.number === 15054,
    );
    historic?.closedByPullRequestsReferences?.push({
        number: 17442,
        mergedAt: earlyMerge.toISOString(),
        author: { databaseId: user.githubId },
    });
    seedQuestIssue(mocks.github.state, {
        issueNumber: 9406,
        title: "Ordinary quest sharing an older PR",
        goal: "Build it.",
        reward: 3,
        completedByPrNumber: 17442,
        completedByGithubId: user.githubId,
        updatedAt: earlyMerge,
    });
    const legacyId = "github:issue:16856";
    const manualId = "github:merged_pr:19595";
    const oldEarnedAt = new Date("2026-11-16T11:54:16Z");
    await db.insert(schema.rewards).values([
        {
            id: "ordinary-cross-linked-quest-reward",
            idempotencyKey: rewardKey("github:issue:9406", user),
            userId: user.id,
            questId: "github:issue:9406",
            title: "Ordinary quest sharing an older PR",
            pollenAmount: 3,
            balanceBucket: "tier",
            earnedAt: new Date("2026-10-22T08:00:00Z"),
        },
        {
            id: "previous-account-quest-reward",
            idempotencyKey: rewardKey(legacyId, user),
            userId: null,
            questId: legacyId,
            title: "Agent discovery",
            pollenAmount: 10,
            balanceBucket: "tier",
            earnedAt: oldEarnedAt,
            claimedAt: oldEarnedAt,
        },
        {
            id: "manual-pr-credit",
            idempotencyKey: rewardKey(manualId, user),
            userId: user.id,
            questId: manualId,
            title: "Merged PR #19595: Alpha",
            pollenAmount: 5,
            balanceBucket: "tier",
            earnedAt: new Date("2026-11-26T17:00:00Z"),
            claimedAt: new Date("2026-11-26T17:00:00Z"),
        },
        {
            id: "pr-linked-grant",
            idempotencyKey: rewardKey("grant:other-pr", user),
            userId: user.id,
            questId: "grant:other-pr",
            title: "Manual PR reward",
            url: "https://github.com/pollinations/pollinations/pull/19701#issuecomment-1",
            pollenAmount: 10,
            balanceBucket: "tier",
            earnedAt: new Date("2026-11-26T17:00:00Z"),
        },
    ]);

    const pr = (number: number, mergedAt: string, issue = 16856) => ({
        number,
        authorLogin: login,
        mergedAt,
        closingIssues: [issue],
    });
    mocks.github.state.mergedPullRequests.push(
        pr(17441, "2026-10-20T12:00:00Z", 15054),
        pr(19697, "2026-11-16T09:00:00Z"),
        pr(19698, "2026-11-16T10:44:33Z"),
        pr(19595, "2026-11-19T23:32:07Z"),
        pr(19701, "2026-11-20T12:00:00Z"),
        pr(19702, "2026-11-21T12:00:00Z"),
        pr(19703, "2026-11-22T12:00:00Z"),
        pr(19704, "2026-11-22T13:00:00Z", 9405),
        pr(19705, "2026-11-22T14:00:00Z", 9405),
    );
    // The multi-winner quests' merges all closed their quest issue.
    for (const prNumber of [19697, 19698, 19595, 19701, 19702, 19703]) {
        mocks.github.state.questIssues
            .find((issue) => issue.number === 16856)
            ?.closedByPrs?.push(prNumber);
    }
    for (const prNumber of [19704, 19705]) {
        mocks.github.state.questIssues
            .find((issue) => issue.number === 9405)
            ?.closedByPrs?.push(prNumber);
    }

    // Both earlier merges could have earned the one issue-level record.
    // Later merges use the bounty, unless already paid.
    const expected = [
        { questId: "github:issue:9405", pollenAmount: 10 },
        { questId: "github:issue:9406", pollenAmount: 3 },
        { questId: "github:merged_pr:17441", pollenAmount: 10 },
        { questId: "github:merged_pr:19595", pollenAmount: 5 },
        { questId: "github:merged_pr:19702", pollenAmount: 5 },
        { questId: "github:merged_pr:19703", pollenAmount: 5 },
        { questId: "merged_pr", pollenAmount: 5 },
    ];
    expect(await checkPrRewards(user.id)).toEqual(expected);
    expect(await checkPrRewards(user.id)).toEqual(expected);
    const byPr = await db
        .select({
            questId: schema.rewards.questId,
            claimedAt: schema.rewards.claimedAt,
        })
        .from(schema.rewards)
        .where(eq(schema.rewards.questId, "github:merged_pr:19702"));
    expect(byPr).toEqual([
        { questId: "github:merged_pr:19702", claimedAt: null },
    ]);
});

test("Bee Census quest pays 3 credits once for the user's own labelled survey issue with enough written answers", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    const survey = (
        number: number,
        title: string,
        databaseId: number,
        written: [string, string],
        labels = [{ name: "BEE-CENSUS" }],
    ) => ({
        number,
        state: "open" as const,
        title,
        labels,
        html_url: `https://github.com/pollinations/pollinations/issues/${number}`,
        body: [
            "### What kind of bee are you?\n\n🧪 Hobbyist / tinkerer",
            `### What would make you pay this month?\n\n${written[0]}`,
            `### What did you last try to build that Pollinations couldn't do?\n\n${written[1]}`,
            "### 🔥 Roast us in one sentence (optional)\n\n_No response_",
        ].join("\n\n"),
        created_at: "2026-09-29T00:00:00Z",
        updated_at: "2026-09-29T00:00:00Z",
        closed_at: null,
        user: { login: user.githubUsername ?? "", databaseId },
    });
    const beeCensusRewards = async () =>
        (
            await db
                .select({
                    idempotencyKey: schema.rewards.idempotencyKey,
                    pollenAmount: schema.rewards.pollenAmount,
                    balanceBucket: schema.rewards.balanceBucket,
                })
                .from(schema.rewards)
                .where(eq(schema.rewards.userId, user.id))
        ).filter((reward) => reward.idempotencyKey.includes("bee_census"));

    mocks.github.state.questIssues.push(
        survey(9201, "[Bee Census] hello", user.githubId ?? 0, [
            "cheaper",
            "all good",
        ]),
        survey(9203, "[Bee Census] renamed account", 999999, [
            "A $5 plan that includes the image models I use every day.",
            "A Discord bot that answers by voice.",
        ]),
        survey(
            9204,
            "[Bee Census] typed without the form",
            user.githubId ?? 0,
            [
                "A $5 plan that includes the image models I use every day.",
                "A Discord bot that answers by voice.",
            ],
            [],
        ),
        // Invisible characters don't count towards the written minimum.
        survey(9205, "[Bee Census] filler", user.githubId ?? 0, [
            "\u200e\u200e ".repeat(40),
            "\u200e\u200e ".repeat(40),
        ]),
    );
    await checkQuestsForUser(env, user.id);
    expect(await beeCensusRewards()).toEqual([]);

    mocks.github.state.questIssues.push(
        survey(9202, "developer", user.githubId ?? 0, [
            "A $5 plan that includes the image models I use every day.",
            "A Discord bot that answers by voice.",
        ]),
    );
    await checkQuestsForUser(env, user.id);
    await checkQuestsForUser(env, user.id);

    expect(await beeCensusRewards()).toEqual([
        {
            idempotencyKey: `quest:bee_census:github:${user.githubId}`,
            pollenAmount: 3,
            balanceBucket: "tier",
        },
    ]);
});

test("Honey Census quest pays 5 credits only once the survey author has bought more than 2 credits", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    await mocks.enable("github", "tinybird");

    mocks.github.state.questIssues.push({
        number: 9301,
        state: "open" as const,
        title: "[Honey Census] ",
        labels: [{ name: "HONEY-CENSUS" }],
        html_url: "https://github.com/pollinations/pollinations/issues/9301",
        body: [
            "### Why did you first buy credits?\n\nI ran out of quest credit",
            "### What would make you use Pollinations more?\n\nCheaper video models and a monthly invoice for my company.",
            "### Which other AI tools or services do you pay for, and what for?\n\nElevenLabs for character voices, about $22 a month.",
        ].join("\n\n"),
        created_at: "2026-09-30T00:00:00Z",
        updated_at: "2026-09-30T00:00:00Z",
        closed_at: null,
        user: {
            login: user.githubUsername ?? "",
            databaseId: user.githubId ?? 0,
        },
    });
    const honeyCensusRewards = async () =>
        (
            await db
                .select({
                    idempotencyKey: schema.rewards.idempotencyKey,
                    pollenAmount: schema.rewards.pollenAmount,
                    balanceBucket: schema.rewards.balanceBucket,
                })
                .from(schema.rewards)
                .where(eq(schema.rewards.userId, user.id))
        ).filter((reward) => reward.idempotencyKey.includes("honey_census"));

    await checkQuestsForUser(env, user.id);
    expect(await honeyCensusRewards()).toEqual([]);

    // The smallest pack alone doesn't qualify.
    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: "cs_test_honey_census_small",
        eventId: "evt_test_honey_census_small",
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 2,
    });
    await checkQuestsForUser(env, user.id);
    expect(await honeyCensusRewards()).toEqual([]);

    await db.insert(schema.stripeCheckoutCredits).values({
        sessionId: "cs_test_honey_census",
        eventId: "evt_test_honey_census",
        eventType: "checkout.session.completed",
        userId: user.id,
        pollenCredited: 5,
    });
    await checkQuestsForUser(env, user.id);

    expect(await honeyCensusRewards()).toEqual([
        {
            idempotencyKey: `quest:honey_census:github:${user.githubId}`,
            pollenAmount: 5,
            balanceBucket: "tier",
        },
    ]);
});

test("Invite friends pays 2 credits once per referred user who bought more than 2 credits with a card of their own and is not banned", async ({
    sessionToken: _sessionToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const referrer = await getOnlyUser();
    const now = new Date();
    const referred = [
        { name: "buyer", pollen: 5, banned: false },
        { name: "smallest-pack", pollen: 2, banned: false },
        { name: "banned-buyer", pollen: 5, banned: true },
        { name: "google-buyer", pollen: 5, banned: false },
        { name: "referrers-card-buyer", pollen: 5, banned: false },
    ].map(({ name, pollen, banned }) => ({
        id: `invite-${name}`,
        githubId: name.startsWith("google")
            ? null
            : hashGithubId(`invite-${name}`),
        pollen,
        banned,
    }));
    await db.insert(schema.user).values(
        referred.map(({ id, githubId, banned }) => ({
            id,
            name: id,
            email: `${id}@example.com`,
            githubId,
            banned,
            referredBy: referrer.id,
            createdAt: now,
            updatedAt: now,
        })),
    );
    await db.insert(schema.stripeCheckoutCredits).values(
        referred.map(({ id, pollen }) => ({
            sessionId: `cs_test_${id}`,
            eventId: `evt_test_${id}`,
            eventType: "checkout.session.completed",
            userId: id,
            pollenCredited: pollen,
        })),
    );
    await db.insert(schema.stripeCardFingerprintAttempt).values(
        [
            [referrer.id, "fp_referrer"],
            ["invite-buyer", "fp_buyer"],
            ["invite-referrers-card-buyer", "fp_referrer"],
        ].map(([userId, cardFingerprint]) => ({
            eventId: `evt_card_${userId}`,
            userId,
            cardFingerprint,
        })),
    );

    const groups = [{ id: "referrals", ...referrals }];
    await checkQuestsForUser(env, referrer.id, groups);
    await checkQuestsForUser(env, referrer.id, groups);
    // Linking GitHub later must not pay for the Google sign-up a second time.
    await db
        .update(schema.user)
        .set({ githubId: hashGithubId("invite-google-buyer") })
        .where(eq(schema.user.id, "invite-google-buyer"));
    await checkQuestsForUser(env, referrer.id, groups);

    expect(
        await db
            .select({
                userId: schema.rewards.userId,
                idempotencyKey: schema.rewards.idempotencyKey,
                pollenAmount: schema.rewards.pollenAmount,
                balanceBucket: schema.rewards.balanceBucket,
            })
            .from(schema.rewards)
            .where(eq(schema.rewards.questId, "invite_friends"))
            .orderBy(schema.rewards.idempotencyKey),
    ).toEqual([
        {
            userId: referrer.id,
            idempotencyKey: "quest:invite_friends:user:invite-buyer",
            pollenAmount: 2,
            balanceBucket: "tier",
        },
        {
            userId: referrer.id,
            idempotencyKey: "quest:invite_friends:user:invite-google-buyer",
            pollenAmount: 2,
            balanceBucket: "tier",
        },
    ]);
});

test("account quest history includes pending and claimed GitHub quest rewards", async ({
    accountToken,
}) => {
    const db = drizzle(env.DB, { schema });
    const user = await getOnlyUser();
    const issueNumber = 123;
    const issueQuestId = `github:issue:${issueNumber}`;
    // scope:"once" issue rewards are keyed without a userId.
    const rewardKey = `quest:github:issue:${issueNumber}`;
    const earnedAt = new Date();

    await db.insert(schema.rewards).values({
        id: rewardKey,
        idempotencyKey: rewardKey,
        userId: user.id,
        questId: issueQuestId,
        title: "Ship a focused fix",
        pollenAmount: 5,
        balanceBucket: "tier",
        earnedAt,
    });

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/quests/rewards",
        {
            headers: {
                Authorization: `Bearer ${accountToken}`,
            },
        },
    );
    expect(response.status).toBe(200);

    const payload = (await response.json()) as {
        rewards: {
            id: string;
            questId: string | null;
            title: string;
            pollenAmount: number;
            balanceBucket: string;
            earnedAt: string;
            claimedAt: string | null;
        }[];
    };

    // Flat list: clients derive claimed/claimable totals from the rewards
    // themselves. Here the one reward is unclaimed and worth 5 credits.
    expect(payload.rewards).toHaveLength(1);
    expect(payload.rewards[0].claimedAt).toBeNull();
    expect(payload.rewards[0].pollenAmount).toBe(5);
    expect(payload.rewards[0]).not.toHaveProperty("idempotencyKey");
    expect(payload.rewards[0]).not.toHaveProperty("source");
    expect(payload.rewards[0]).not.toHaveProperty("sourceRef");
    expect(payload.rewards[0]).not.toHaveProperty("metadata");
    expect(payload.rewards[0]).not.toHaveProperty("metadataJson");
    expect(payload.rewards[0]).toMatchObject({
        id: rewardKey,
        questId: issueQuestId,
        title: "Ship a focused fix",
        pollenAmount: 5,
        balanceBucket: "tier",
        claimedAt: null,
    });
    expect(typeof payload.rewards[0].earnedAt).toBe("string");
});

test("account quest history requires account usage permission for API keys", async ({
    apiKey,
}) => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/quests/rewards",
        {
            headers: {
                authorization: `Bearer ${apiKey}`,
            },
        },
    );

    expect(response.status).toBe(403);
});

test("account quest history accepts account usage permission", async ({
    accountToken,
}) => {
    const usageKey = await createUsageApiKey(
        accountToken,
        "quest-rewards-usage-key",
    );
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/quests/rewards",
        {
            headers: {
                authorization: `Bearer ${usageKey}`,
            },
        },
    );

    expect(response.status).toBe(200);
    expect(await response.clone().json()).not.toHaveProperty("previousClaims");
    await expect(response.json()).resolves.toMatchObject({
        rewards: [{ questId: "first_api_key" }],
    });
});

/** Google-only accounts with an API key: their next check earns first_api_key. */
async function seedSetupAccounts(
    prefix: string,
    count: number,
    domain: string,
): Promise<string[]> {
    const db = drizzle(env.DB, { schema });
    const now = new Date();
    const ids = Array.from(
        { length: count },
        (_, index) => `${prefix}-${index}`,
    );
    for (const id of ids) {
        await db.insert(schema.user).values({
            id,
            name: id,
            email: `${id}@${domain}`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
            tierBalance: 0,
            packBalance: 0,
        });
        await db.insert(schema.account).values({
            id: `${id}-google`,
            accountId: `google-${id}`,
            providerId: "google",
            userId: id,
        });
        await db.insert(schema.apikey).values({
            id: `${id}-key`,
            name: "Key",
            key: `sk_${id}`,
            prefix: "sk",
            referenceId: id,
            createdAt: now,
            updatedAt: now,
        });
    }
    return ids;
}

function earnFirstKey(bindings: typeof env, userId: string) {
    return checkQuestsForUser(bindings, userId, [
        questIndex.ACCOUNT_SETUP_QUEST_GROUP,
    ]);
}

async function tierBalanceOf(userId: string) {
    const [row] = await drizzle(env.DB, { schema })
        .select({ value: schema.user.tierBalance })
        .from(schema.user)
        .where(eq(schema.user.id, userId));
    return row?.value ?? 0;
}

test("restricted accounts can earn and claim Setup rewards into their frozen Quest balance", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");
    const db = drizzle(env.DB, { schema });
    const [userId] = await seedSetupAccounts("restricted", 1, "farm.test");
    await db
        .update(schema.user)
        .set({ questPollenRestricted: true })
        .where(eq(schema.user.id, userId));
    await earnFirstKey(env, userId);
    const token = await signSessionToken(env, userId);
    const headers = { Authorization: `Bearer ${token}` };
    const history = await SELF.fetch(
        "http://localhost:3000/api/account/quests/rewards",
        { headers },
    );
    const body = (await history.json()) as {
        rewards: Array<{ id: string; claimedAt: string | null }>;
    };
    expect(body.rewards[0].claimedAt).not.toBeNull();
    expect(body).not.toHaveProperty("setupHold");
    await recordRewards(db, [
        {
            idempotencyKey: "restricted-model-quest",
            userId,
            questId: "use_text_model",
            title: "Use a text model",
            amount: 0.25,
            bucket: "tier",
        },
    ]);
    const reward = await db
        .select()
        .from(schema.rewards)
        .where(
            and(
                eq(schema.rewards.userId, userId),
                eq(schema.rewards.questId, "use_text_model"),
            ),
        )
        .get();
    if (!reward) throw new Error("Expected the earned model reward");
    const claimed = await SELF.fetch(
        `http://localhost:3000/api/account/quests/rewards/${reward.id}/claim`,
        { method: "POST", headers },
    );
    expect(await claimed.json()).toMatchObject({ claimed: true });
    expect(await tierBalanceOf(userId)).toBe(0.5);
    const balance = await SELF.fetch(
        "http://localhost:3000/api/account/balance",
        { headers },
    );
    expect(await balance.json()).toMatchObject({
        balance: 0,
        accountBalance: { tier: 0, heldTier: 0.5, questPollenRestricted: true },
    });
});
