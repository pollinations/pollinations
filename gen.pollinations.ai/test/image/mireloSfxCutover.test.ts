import {
    getCostDefinition,
    getRegistryModelDefinition,
} from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

// fal's public model page (fetched 2026-12-13): "$0.010 per second through
// December 13, 2026 (33% off the standard $0.015 per second), then $0.015
// per second." The registry rate must read the cutover at request time so
// warm workers also quote the list price (the flux-3-image convention).
const MIRELO_PROMO_END = Date.parse("2026-12-14T00:00:00Z");

afterEach(() => {
    vi.restoreAllMocks();
});

describe("mirelo/sfx-2.0 promo cutover (fal flips to $0.015/s on 2026-12-14)", () => {
    it("quotes $0.01/s through 2026-12-13 (the launch promo price)", () => {
        vi.spyOn(Date, "now").mockReturnValue(MIRELO_PROMO_END - 1);
        expect(
            getCostDefinition("mirelo/sfx-2.0")?.completionVideoSeconds,
        ).toBe(0.01);
    });

    it("quotes $0.015/s from 2026-12-14 (the standard list price)", () => {
        vi.spyOn(Date, "now").mockReturnValue(MIRELO_PROMO_END);
        expect(
            getCostDefinition("mirelo/sfx-2.0")?.completionVideoSeconds,
        ).toBe(0.015);
    });

    it("exposes the same cutover on the model definition the catalog lists", () => {
        vi.spyOn(Date, "now").mockReturnValue(MIRELO_PROMO_END);
        const definition = getRegistryModelDefinition("mirelo/sfx-2.0");
        expect(definition.cost.completionVideoSeconds).toBe(0.015);
    });
});
