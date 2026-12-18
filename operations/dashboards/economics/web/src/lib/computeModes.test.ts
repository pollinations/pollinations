import { describe, expect, it } from "vitest";
import type { Data, OpPollenRow, VendorLedgerRow } from "../types";
import {
    computeModeIndex,
    directDeliveryData,
    managedInferenceData,
    providerMonthComputeMode,
} from "./computeModes";

const cloud = (
    vendor: string,
    type: string,
    month = "2026-07",
): VendorLedgerRow => ({
    entry_id: `${month}-${vendor}-${type}`,
    source: "dashboard",
    vendor,
    type,
    start: `${month}-01`,
    end: `${month}-31`,
    credit: -5,
    paid: 0,
    currency: "USD",
    resource_id: "",
    resource_name: "",
    resource_sku: "",
    resource_count: 0,
    model: "",
    evidence: "evidence",
    recorded_at: `${month}-31 00:00:00`,
});

const pollen = (vendor: string, month = "2026-07"): OpPollenRow => ({
    month,
    vendor,
    model: "model",
    currency: "USD",
    cost_paid: 1,
    cost_quests: 0,
    price_paid: 1,
    price_quests: 0,
    byop_paid: 0,
    byop_quests: 0,
    model_paid: 0,
    model_quests: 0,
    requests_paid: 1,
    requests_quests: 0,
});

describe("compute modes", () => {
    it("classifies provider-months from their observed cost mechanism", () => {
        const data: Data = {
            vendorLedger: [
                cloud("openai", "inference"),
                cloud("vast.ai", "gpu"),
                cloud("modal", "inference"),
                cloud("modal", "gpu"),
            ],
        };
        const index = computeModeIndex(data);

        expect(providerMonthComputeMode(index, "2026-07", "openai")).toBe(
            "managed-inference",
        );
        expect(providerMonthComputeMode(index, "2026-07", "vast.ai")).toBe(
            "gpu-capacity",
        );
        expect(providerMonthComputeMode(index, "2026-07", "modal")).toBe(
            "mixed",
        );
    });

    it("keeps mixed credits unallocated while retaining inference costs", () => {
        const data: Data = {
            vendorLedger: [
                cloud("openai", "inference"),
                cloud("modal", "inference"),
                cloud("modal", "gpu"),
            ],
            opPollen: [pollen("openai"), pollen("modal")],
        };
        const result = managedInferenceData(data);

        expect(result.vendorLedger?.map((row) => row.vendor)).toEqual([
            "openai",
            "modal",
        ]);
        expect(result.opPollen?.map((row) => row.vendor)).toEqual(["openai"]);
    });

    it("keeps a month unclassified when it has no cloud row", () => {
        const data: Data = {
            opPollen: [pollen("openai"), pollen("vast.ai")],
        };
        const index = computeModeIndex(data);

        expect(providerMonthComputeMode(index, "2026-07", "openai")).toBe(
            "unclassified",
        );
        expect(providerMonthComputeMode(index, "2026-07", "vast.ai")).toBe(
            "unclassified",
        );
    });

    it("includes known API usage without inventing provider costs or borrowing another month", () => {
        const data: Data = {
            opPollen: [
                "aws",
                "azure",
                "google",
                "perplexity",
                "openai",
                "vast.ai",
                "modal",
                "unknown",
                "exa",
            ].map((vendor) => pollen(vendor)),
        };
        const result = managedInferenceData(data);
        expect(result.opPollen?.map((row) => row.vendor)).toEqual([
            "aws",
            "azure",
            "google",
            "perplexity",
            "openai",
        ]);
        expect(result.vendorLedger).toEqual([]);
    });

    it("keeps an observed GPU or mixed month out even for a known API provider", () => {
        const result = managedInferenceData({
            opPollen: [pollen("aws"), pollen("azure")],
            vendorLedger: [
                cloud("aws", "gpu"),
                cloud("azure", "gpu"),
                cloud("azure", "inference"),
            ],
        });
        expect(result.opPollen).toEqual([]);
    });

    it("ignores zero-value witness rows when classifying compute mode", () => {
        const inference = cloud("modal", "inference");
        const witness = cloud("modal", "gpu");
        witness.entry_id = "modal-gpu-witness";
        witness.credit = 0;
        witness.paid = 0;

        const data: Data = {
            vendorLedger: [inference, witness],
            opPollen: [pollen("modal")],
        };
        const index = computeModeIndex(data);

        expect(providerMonthComputeMode(index, "2026-07", "modal")).toBe(
            "managed-inference",
        );
        expect(managedInferenceData(data, index).opPollen).toHaveLength(1);
    });

    it("keeps community economics out of managed inference", () => {
        const result = managedInferenceData({
            vendorLedger: [
                cloud("openai", "inference"),
                cloud("community", "inference"),
            ],
            opPollen: [pollen("openai"), pollen("community")],
        });

        expect(result.vendorLedger?.map((row) => row.vendor)).toEqual([
            "openai",
        ]);
        expect(result.opPollen?.map((row) => row.vendor)).toEqual(["openai"]);
    });

    it("excludes infrastructure usage from direct delivery without requiring a monthly bill", () => {
        const result = directDeliveryData({
            opPollen: [pollen("openai"), pollen("exa"), pollen("cloudflare")],
        });
        expect(result.opPollen?.map((row) => row.vendor)).toEqual(["openai"]);
    });

    it("keeps inference and GPU costs together for vendor economics while excluding infrastructure", () => {
        const result = directDeliveryData({
            vendorLedger: [
                cloud("modal", "inference"),
                cloud("modal", "gpu"),
                cloud("modal", "infra"),
                cloud("community", "gpu"),
            ],
            opPollen: [pollen("modal"), pollen("community")],
        });

        expect(result.vendorLedger?.map((row) => row.type)).toEqual([
            "inference",
            "gpu",
        ]);
        expect(result.opPollen?.map((row) => row.vendor)).toEqual(["modal"]);
    });
});
