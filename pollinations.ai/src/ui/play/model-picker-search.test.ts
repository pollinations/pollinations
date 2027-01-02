import { describe, expect, it } from "vitest";
import {
    modelMatchesPickerQuery,
    searchPickerModels,
} from "./model-picker-search";

const klein = {
    id: "black-forest-labs/flux.2-klein-4b",
    title: "FLUX.2 Klein 4B",
    aliases: ["klein"],
    publisher: "Black Forest Labs",
};

describe("searchPickerModels", () => {
    const free = { ...klein, paidOnly: false };
    const paid = {
        ...klein,
        paidOnly: true,
        title: "FLUX Pro",
        id: "flux-pro",
        aliases: ["pro"],
    };

    it("counts only eligible matches when offering to clear a filter", () => {
        expect(searchPickerModels([free, paid], "flux", true)).toEqual({
            eligibleModels: [free],
            available: [free],
            requiresPaid: false,
        });
        expect(
            searchPickerModels([free, paid], "flux", false).available,
        ).toEqual([free, paid]);
    });

    it("distinguishes a paid-only match from an unknown model", () => {
        expect(searchPickerModels([free, paid], "pro", true)).toEqual({
            eligibleModels: [free],
            available: [],
            requiresPaid: true,
        });
        expect(searchPickerModels([free, paid], "missing", true)).toEqual({
            eligibleModels: [free],
            available: [],
            requiresPaid: false,
        });
    });
});

describe("modelMatchesPickerQuery", () => {
    it("keeps every model when the search is blank", () => {
        expect(modelMatchesPickerQuery(klein, "  ")).toBe(true);
    });

    it("matches the display name, model id, alias and publisher", () => {
        expect(modelMatchesPickerQuery(klein, "klein 4b")).toBe(true);
        expect(modelMatchesPickerQuery(klein, "FLUX.2-KLEIN")).toBe(true);
        expect(modelMatchesPickerQuery(klein, "klein")).toBe(true);
        expect(modelMatchesPickerQuery(klein, "black forest")).toBe(true);
    });

    it("rejects a model that matches none of those fields", () => {
        expect(modelMatchesPickerQuery(klein, "seedance")).toBe(false);
    });
});
