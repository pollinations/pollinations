import { describe, expect, it } from "vitest";
import { stripeAutoTopUpAttempt } from "./better-auth.ts";

describe("stripe_auto_top_up_attempt timestamps", () => {
    it("reads millisecond values written by Date.now() as the same date", () => {
        const now = Date.UTC(2026, 11, 21, 12, 0, 0);
        const columns = [
            ["createdAt", stripeAutoTopUpAttempt.createdAt],
            ["updatedAt", stripeAutoTopUpAttempt.updatedAt],
            ["completedAt", stripeAutoTopUpAttempt.completedAt],
        ] as const;

        for (const [name, column] of columns) {
            expect(
                (column.mapFromDriverValue(now) as Date).getTime(),
                name,
            ).toBe(now);
            expect(column.mapToDriverValue(new Date(now)), name).toBe(now);
        }
    });
});
