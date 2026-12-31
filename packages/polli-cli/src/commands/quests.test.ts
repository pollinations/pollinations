import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import { questsCommand } from "./quests.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

function run(
    args: string[],
    quests: readonly unknown[],
    rewardResponse = () => Response.json({ rewards: [] }),
) {
    setKeyOverride("sk_test");
    setOutputMode("json");
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        output.push(String(value));
        return true;
    });
    vi.stubGlobal("fetch", async (url: string) =>
        url.endsWith("/quests/rewards")
            ? rewardResponse()
            : Response.json({ quests }),
    );
    return questsCommand
        .parseAsync(args, { from: "user" })
        .then(() => JSON.parse(output.join("")) as Record<string, unknown>[]);
}

const base = {
    description: "",
    category: "setup",
    rewardAmount: 1,
    balanceBucket: "tier",
    url: null,
};

const QUESTS = [
    { ...base, id: "q_open", title: "open", state: "available" },
    {
        ...base,
        id: "q_claimed",
        title: "claimed",
        state: "available",
        reward: {
            id: "r",
            questId: "q_claimed",
            title: "reward",
            pollenAmount: 1,
            balanceBucket: "tier",
            earnedAt: "2026-10-01T00:00:00.000Z",
            claimedAt: "2026-10-01T00:00:01.000Z",
        },
    },
    {
        ...base,
        id: "q_closed",
        title: "completed by someone else",
        state: "completed",
        status: "completed",
    },
] as const;

describe("quests claim state", () => {
    it("reports quests closed by others as closed, not claimed", async () => {
        const out = await run([], QUESTS);
        const byId = Object.fromEntries(out.map((q) => [q.id, q.status]));
        expect(byId).toEqual({
            q_open: "open",
            q_claimed: "claimed",
            q_closed: "closed",
        });
    });
});

describe("quests human output", () => {
    it("shows rewards as dollars with the balance icon", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const printed: string[] = [];
        const capture = (value: unknown) => {
            printed.push(String(value));
            return true;
        };
        vi.spyOn(process.stdout, "write").mockImplementation(capture);
        vi.spyOn(process.stderr, "write").mockImplementation(capture);
        const claimable = (id: string) => ({
            ...base,
            id,
            title: id,
            state: "available",
            reward: {
                id: `r_${id}`,
                questId: id,
                title: "reward",
                pollenAmount: 0.1,
                balanceBucket: "tier",
                earnedAt: "2026-10-01T00:00:00.000Z",
                claimedAt: null,
            },
        });
        const quests = [claimable("a"), claimable("b"), claimable("c")];
        vi.stubGlobal("fetch", async (url: string) =>
            Response.json(
                url.endsWith("/quests/rewards")
                    ? { rewards: quests.map((quest) => quest.reward) }
                    : { quests },
            ),
        );

        await questsCommand.parseAsync([], { from: "user" });

        const out = printed.join("");
        expect(out).toContain("3 reward(s) ready to claim (🌱 $0.3)");
        expect(out).toContain("🌱 $0.1");
        expect(out).not.toContain("tier");
    });
});

describe("quests zero-reward display", () => {
    it("shows varies instead of $0 for a quest without a fixed amount", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const printed: string[] = [];
        const capture = (value: unknown) => {
            printed.push(String(value));
            return true;
        };
        vi.spyOn(process.stdout, "write").mockImplementation(capture);
        vi.spyOn(process.stderr, "write").mockImplementation(capture);
        const quest = {
            ...base,
            id: "security_report",
            title: "Report a security vulnerability",
            description:
                "You earn $2 for low severity, $7 for medium, $15 for high, or $30 for critical.",
            state: "available",
            rewardAmount: 0,
        };
        vi.stubGlobal("fetch", async (url: string) =>
            Response.json(
                url.endsWith("/quests/rewards")
                    ? { rewards: [] }
                    : { quests: [quest] },
            ),
        );

        await questsCommand.parseAsync([], { from: "user" });

        const out = printed.join("");
        expect(out).toContain("varies");
        expect(out).not.toContain("$0");
    });
});

describe("quests filters", () => {
    it("--closed lists only quests completed by someone else", async () => {
        const out = await run(["--closed"], QUESTS);
        expect(out.map((q) => q.id)).toEqual(["q_closed"]);
    });
});

it("counts older and repeated unclaimed rewards even when the newest was claimed", async () => {
    setKeyOverride("sk_test");
    const printed: string[] = [];
    const capture = (value: unknown) => {
        printed.push(String(value));
        return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(capture);
    vi.spyOn(process.stderr, "write").mockImplementation(capture);
    const latest = QUESTS[1].reward;
    const quests = [QUESTS[1]];
    const rewards = [
        latest,
        { ...latest, id: "old1", pollenAmount: 5, claimedAt: null },
        { ...latest, id: "old2", pollenAmount: 5, claimedAt: null },
    ];
    vi.stubGlobal("fetch", async (url: string) =>
        Response.json(
            url.endsWith("/quests/rewards") ? { rewards } : { quests },
        ),
    );
    await questsCommand.parseAsync(["--claimable"], { from: "user" });

    const out = printed.join("");
    expect(out).toContain("2 reward(s) ready to claim (🌱 $10)");
    expect(out).toMatch(/claimable\s+setup\s+🌱 \$5 ×2\s+claimed/);
});

describe("repeat quest reward history", () => {
    const quest = QUESTS[1];
    const latest = quest.reward;
    const older = [
        { ...latest, id: "old1", pollenAmount: 5, claimedAt: null },
        {
            ...latest,
            id: "old2",
            pollenAmount: 2,
            balanceBucket: "pack",
            claimedAt: null,
        },
    ];

    it("keeps the latest catalog reward and lists every pending reward in JSON", async () => {
        const out = await run(["--claimable"], [quest], () =>
            Response.json({ rewards: [latest, ...older] }),
        );
        expect(out).toEqual([
            { ...quest, status: "claimable", claimableRewards: older },
        ]);
    });

    it("does not infer a claimable reward from the catalog", async () => {
        const available = { ...quest, reward: older[0] };
        await expect(run(["--claimable"], [available])).resolves.toEqual([]);
    });

    it("reports a rewards endpoint failure instead of showing partial output", async () => {
        const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        await expect(
            run(
                ["--claimable"],
                [{ ...quest, reward: older[0] }],
                () =>
                    new Response("service temporarily unavailable", {
                        status: 503,
                    }),
            ),
        ).rejects.toThrow("exit 1");
        expect(stderr).toHaveBeenCalledWith(
            expect.stringContaining("Failed to fetch quests"),
        );
        expect(process.stdout.write).not.toHaveBeenCalled();
    });
});
