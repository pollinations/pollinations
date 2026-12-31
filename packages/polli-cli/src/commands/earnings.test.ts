import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import {
    type EarningsRow,
    earningsCommand,
    totalPollenEarned,
} from "./earnings.js";

const row = (overrides: Partial<EarningsRow> = {}): EarningsRow => ({
    date: "",
    entity_id: "app_1",
    entity_name: "My App",
    source: "byop_markup",
    requests: 10,
    baseline_price: 0.5,
    pollen_earned: 0.1,
    paid_earned: 0.08,
    tier_earned: 0.02,
    cost_usd: 0.5,
    reward_rate: 0.2,
    ...overrides,
});

describe("totalPollenEarned", () => {
    it("sums credits across entities", () => {
        const perEntity = [
            row({ pollen_earned: 0.1 }),
            row({ pollen_earned: 2.5 }),
        ];
        expect(totalPollenEarned(perEntity)).toBeCloseTo(2.6);
    });

    it("returns 0 for an empty rollup", () => {
        expect(totalPollenEarned([])).toBe(0);
    });
});

describe("earnings command validation", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    function prepare() {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        const stderr = vi
            .spyOn(process.stderr, "write")
            .mockImplementation(() => true);
        const fetch = vi.fn(async (_url: string) =>
            Response.json({ daily: [], perEntity: [row()] }),
        );
        vi.stubGlobal("fetch", fetch);
        return { fetch, stdout, stderr };
    }

    it.each(["abc", "0", "-5", "1.5", "", "366"])(
        "rejects invalid --days %j before fetching",
        async (days) => {
            const { fetch, stderr } = prepare();
            await expect(
                earningsCommand.parseAsync(["--days", days], { from: "user" }),
            ).rejects.toThrow(ExitSignal);
            expect(stderr.mock.calls).toEqual([
                [
                    expect.stringContaining(
                        "--days must be an integer between 1 and 365",
                    ),
                ],
            ]);
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("passes valid --days through to /account/earnings", async () => {
        const { fetch, stdout } = prepare();
        await earningsCommand.parseAsync(["--days", "365"], { from: "user" });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0]?.[0])).toContain(
            "/account/earnings?days=365",
        );
        const out = JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""));
        expect(out.perEntity).toHaveLength(1);
    });

    it("defaults --days to 30", async () => {
        const { fetch } = prepare();
        await earningsCommand.parseAsync([], { from: "user" });
        expect(String(fetch.mock.calls[0]?.[0])).toContain(
            "/account/earnings?days=30",
        );
    });
});
