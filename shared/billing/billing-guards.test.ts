import { describe, expect, it } from "vitest";
import {
    atomicAdjustApiKeyBalance,
    atomicCreditUserBalance,
    atomicDeductUserBalance,
    atomicReserveApiKeyBalance,
} from "./deduction.ts";

const unusedDb = {} as never;

describe("shared billing finite-amount ledger guards", () => {
    for (const bad of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
    ]) {
        it(`rejects ${String(bad)} in all four atomic ledger write primitives`, async () => {
            await expect(
                atomicDeductUserBalance(unusedDb, "u1", bad),
            ).rejects.toThrow(RangeError);
            await expect(
                atomicReserveApiKeyBalance(unusedDb, "k1", bad),
            ).rejects.toThrow(RangeError);
            await expect(
                atomicAdjustApiKeyBalance(unusedDb, "k1", bad),
            ).rejects.toThrow(RangeError);
            await expect(
                atomicCreditUserBalance(unusedDb, "u1", "pack", bad),
            ).rejects.toThrow(RangeError);
        });
    }
});
