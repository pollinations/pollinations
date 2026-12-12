import { describe, expect, it } from "vitest";
import {
    questClaimableAmount,
    questNavLabel,
} from "../frontend/src/components/quests/quest-nav-status.ts";

const available = (id: string) => ({ id, state: "available" });
const reward = (
    questId: string | null,
    claimedAt: string | null,
    pollenAmount = 1,
) => ({
    questId,
    claimedAt,
    pollenAmount,
});

describe("questNavLabel", () => {
    it("prioritizes rewards ready to claim", () => {
        expect(
            questNavLabel(
                [available("new-quest")],
                [reward("done", null), reward("other", null)],
            ),
        ).toBe("2 claimable");
    });

    it("counts available quests the account has not completed", () => {
        expect(
            questNavLabel(
                [
                    available("done"),
                    available("new-1"),
                    available("new-2"),
                    { id: "later", state: "coming_soon" },
                ],
                [reward("done", "2026-09-09T00:00:00Z")],
            ),
        ).toBe("2 new!");
    });

    it("counts Setup rewards as claimable", () => {
        const setup = { ...available("done"), category: "setup" };
        expect(questNavLabel([setup], [reward("done", null)])).toBe(
            "1 claimable",
        );
    });

    it("hides the badge when nothing needs attention", () => {
        expect(
            questNavLabel(
                [available("done")],
                [reward("done", "2026-09-09T00:00:00Z")],
            ),
        ).toBeNull();
    });
});

describe("questClaimableAmount", () => {
    it("adds up only the rewards not yet claimed", () => {
        expect(
            questClaimableAmount([
                reward("a", null, 5),
                reward("b", null, 0.5),
                reward("c", "2026-09-09T00:00:00Z", 10),
            ]),
        ).toBe(5.5);
    });

    it("does not lose a cent to float drift", () => {
        expect(
            questClaimableAmount([
                reward("a", null, 0.1),
                reward("b", null, 0.2),
            ]),
        ).toBe(0.3);
    });
});
