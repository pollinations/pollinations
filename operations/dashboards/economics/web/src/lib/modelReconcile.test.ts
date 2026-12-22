import { describe, expect, it } from "vitest";
import type { Data, OpPollenRow, VendorLedgerRow } from "../types";
import {
    assignedSharePct,
    modelReconcileRows,
    modelReconcileSummary,
    visibleModelReconcileRows,
} from "./modelReconcile";

const cloud = (over: Partial<VendorLedgerRow> = {}): VendorLedgerRow => ({
    entry_id: "cloud-test",
    source: "provider",
    vendor: "aws",
    type: "inference",
    start: "2026-07-01 00:00:00",
    end: "2026-08-01 00:00:00",
    credit: 0,
    paid: 0,
    currency: "USD",
    resource_id: "",
    resource_name: "",
    resource_sku: "",
    resource_count: 1,
    model: "provider display label",
    evidence: "provider statement",
    recorded_at: "2026-08-10 00:00:00",
    ...over,
});

const pollen = (over: Partial<OpPollenRow> = {}): OpPollenRow => ({
    source: "tinybird",
    month: "2026-07",
    vendor: "bedrock",
    model: "claude",
    currency: "POLLEN",
    cost_paid: 0,
    cost_quests: 0,
    price_paid: 0,
    price_quests: 0,
    byop_paid: 0,
    byop_quests: 0,
    model_paid: 0,
    model_quests: 0,
    requests_paid: 0,
    requests_quests: 0,
    ...over,
});

const data = (over: Partial<Data>): Data => ({
    opTransactions: [],
    vendorLedger: [],
    opPollen: [],
    ...over,
});

describe("modelReconcileRows", () => {
    it("matches the Wan 1080p line exactly while preserving the separate all-route gap", () => {
        const invoiceLine = cloud({
            vendor: "replicate",
            start: "2026-09-01 00:00:00",
            end: "2026-10-01 00:00:00",
            model: "wan-pro-1080p",
            paid: -64.8,
            resource_sku: "Output video duration (seconds): wan-27-i2v-1080p",
            resource_count: 432,
            resource_name: "Wan 1080p image-to-video",
        });
        const billed = pollen({
            vendor: "replicate",
            month: "2026-09",
            model: "alibaba/wan-2.7",
            currency: "USD",
            price_paid: 64.8,
            cost_paid: 64.8,
            requests_paid: 72,
        });
        const input = data({ vendorLedger: [invoiceLine], opPollen: [billed] });
        const original = JSON.stringify(input);
        const [exact] = modelReconcileRows(input);
        expect(exact.models).toHaveLength(1);
        expect(exact.models[0]).toMatchObject({
            model: "alibaba/wan-2.7",
            status: "allocated",
            providerUsageUsd: 64.8,
            paidPollenUsd: 64.8,
            meterGapUsd: 0,
            netCashContributionUsd: 0,
        });
        expect(JSON.stringify(input)).toBe(original);
        const [allRoutes] = modelReconcileRows(
            data({
                vendorLedger: [
                    invoiceLine,
                    {
                        ...invoiceLine,
                        entry_id: "other-routes",
                        model: "wan-pro",
                        resource_sku: "other Wan routes",
                        paid: -41.6,
                    },
                ],
                opPollen: [{ ...billed, price_paid: 105.4, cost_paid: 105.4 }],
            }),
        );
        expect(allRoutes.models).toHaveLength(1);
        expect(allRoutes.providerUsageUsd).toBeCloseTo(106.4);
        expect(allRoutes.models[0].meterGapUsd).toBeCloseTo(1);
        expect(allRoutes.models[0].netCashContributionUsd).toBeCloseTo(-1);
    });

    it("joins exact historical and rollout spellings without rewriting source records", () => {
        const canonical = "openai/gpt-image-1-mini";
        const input = data({
            opPollen: [
                pollen({
                    month: "2026-08",
                    vendor: "azure",
                    model: "gptimage",
                    price_paid: 7,
                    cost_paid: 7,
                }),
                pollen({
                    month: "2026-09",
                    vendor: "azure",
                    model: "gptimage",
                    price_paid: 10,
                    cost_paid: 10,
                }),
                pollen({
                    month: "2026-09",
                    vendor: "azure",
                    model: canonical,
                    price_paid: 5,
                    cost_paid: 5,
                }),
            ],
            vendorLedger: [
                cloud({
                    vendor: "azure",
                    model: "gptimage",
                    paid: -7,
                    start: "2026-08-01 00:00:00",
                    end: "2026-09-01 00:00:00",
                }),
                cloud({
                    vendor: "azure",
                    model: "gptimage",
                    paid: -15,
                    start: "2026-09-01 00:00:00",
                    end: "2026-10-01 00:00:00",
                }),
            ],
        });
        const original = JSON.stringify(input);
        const rows = modelReconcileRows(input);
        const august = rows.find((row) => row.month === "2026-08");
        const september = rows.find((row) => row.month === "2026-09");
        if (!august || !september)
            throw new Error("Missing reconciliation month");
        expect(august.models.map((row) => row.model)).toEqual([canonical]);
        expect(september.models.map((row) => row.model)).toEqual([canonical]);
        expect(september.providerCashUsd).toBe(15);
        expect(september.paidPollenUsd).toBe(15);
        expect(september.models[0].status).toBe("allocated");
        expect(JSON.stringify(input)).toBe(original);
    });

    it("maps provider labels for canonical-only usage without absorbing unknown aliases", () => {
        const [row] = modelReconcileRows(
            data({
                opPollen: [
                    pollen({
                        vendor: "alibaba",
                        model: "qwen/qwen-image",
                        cost_paid: 4,
                        price_paid: 4,
                    }),
                    pollen({
                        vendor: "alibaba",
                        model: "owner/unmapped",
                        cost_paid: 2,
                        price_paid: 2,
                    }),
                ],
                vendorLedger: [
                    cloud({
                        vendor: "alibaba",
                        model: "qwen-image-plus",
                        paid: -4,
                    }),
                ],
            }),
        );
        expect(
            row.models.find((model) => model.model === "qwen/qwen-image")
                ?.status,
        ).toBe("allocated");
        expect(
            row.models.find((model) => model.model === "owner/unmapped")
                ?.status,
        ).toBe("unallocated");
        expect(
            row.models.find((model) => model.model === "owner/unmapped")
                ?.providerUsageUsd,
        ).toBeNull();
    });
    it("splits paid and Quest traffic through cash and credit funding", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -60, credit: -15 }),
                    cloud({ model: "nova", paid: -20, credit: -5 }),
                ],
                opPollen: [
                    pollen({
                        model: "claude",
                        cost_paid: 60,
                        cost_quests: 15,
                        price_paid: 100,
                        price_quests: 20,
                        byop_paid: 5,
                        model_paid: 5,
                    }),
                    pollen({
                        model: "nova",
                        cost_paid: 20,
                        cost_quests: 5,
                        price_paid: 40,
                        price_quests: 10,
                    }),
                ],
            }),
        );

        expect(row.month).toBe("2026-07");
        expect(row.vendor).toBe("aws");
        expect(row.status).toBe("both sources");
        expect(row.paidPollenUsd).toBe(140);
        expect(row.questPollenUsd).toBe(30);
        expect(row.retainedPaidUsd).toBe(130);
        expect(row.pollenMeterUsd).toBe(100);
        expect(row.providerCashUsd).toBe(80);
        expect(row.providerCreditUsd).toBe(20);
        expect(row.meterGapUsd).toBe(0);
        expect(row.paidProviderCashUsd).toBe(64);
        expect(row.questProviderCashUsd).toBe(16);
        expect(row.paidProviderCreditUsd).toBe(16);
        expect(row.questProviderCreditUsd).toBe(4);
        expect(row.paidPollenOnCreditsUsd).toBe(28);
        expect(row.questPollenOnCreditsUsd).toBe(6);
        expect(row.paidContributionUsd).toBe(66);
        expect(row.questCashSubsidyUsd).toBe(16);
        expect(row.netCashContributionUsd).toBe(50);

        const claude = row.models.find(
            (model) => model.model === "anthropic/claude-sonnet-4.6",
        );
        const nova = row.models.find(
            (model) => model.model === "amazon/nova-2-lite-v1",
        );
        if (!claude || !nova) throw new Error("allocated models missing");
        expect(claude.paidPollenUsd).toBe(100);
        expect(claude.questPollenUsd).toBe(20);
        expect(claude.providerCashUsd).toBe(60);
        expect(claude.providerCreditUsd).toBe(15);
        expect(claude.paidProviderCashUsd).toBe(48);
        expect(claude.questProviderCashUsd).toBe(12);
        expect(claude.paidProviderCreditUsd).toBe(12);
        expect(claude.questProviderCreditUsd).toBe(3);
        expect(claude.paidPollenOnCreditsUsd).toBe(20);
        expect(claude.questPollenOnCreditsUsd).toBe(4);
        expect(claude.paidContributionUsd).toBe(42);
        expect(claude.questCashSubsidyUsd).toBe(12);
        expect(claude.netCashContributionUsd).toBe(30);
        expect(nova.providerCashUsd).toBe(20);
        expect(nova.providerCreditUsd).toBe(5);
        expect(nova.paidContributionUsd).toBe(24);
        expect(nova.questCashSubsidyUsd).toBe(4);
        expect(nova.netCashContributionUsd).toBe(20);
        expect(
            row.models.reduce(
                (sum, model) => sum + (model.providerCashUsd ?? 0),
                0,
            ),
        ).toBe(row.providerCashUsd);
        expect(
            row.models.reduce(
                (sum, model) => sum + (model.providerCreditUsd ?? 0),
                0,
            ),
        ).toBe(row.providerCreditUsd);
    });

    it("uses complete canonical model funding instead of proportional allocation", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        entry_id: "claude-input",
                        model: "claude",
                        paid: -70,
                    }),
                    cloud({
                        entry_id: "claude-output",
                        model: "claude",
                        paid: -20,
                    }),
                    cloud({
                        entry_id: "nova",
                        model: "nova",
                        paid: -10,
                    }),
                ],
                opPollen: [
                    pollen({
                        model: "claude",
                        cost_paid: 60,
                        price_paid: 120,
                    }),
                    pollen({
                        model: "nova",
                        cost_paid: 40,
                        price_paid: 50,
                    }),
                ],
            }),
        );

        const claude = row.models.find(
            (model) => model.model === "anthropic/claude-sonnet-4.6",
        );
        const nova = row.models.find(
            (model) => model.model === "amazon/nova-2-lite-v1",
        );
        if (!claude || !nova) throw new Error("direct models missing");
        expect(claude.providerCashUsd).toBe(90);
        expect(claude.meterGapUsd).toBe(30);
        expect(nova.providerCashUsd).toBe(10);
        expect(nova.meterGapUsd).toBe(-30);
        expect(row.paidProviderCashUsd).toBe(100);
    });

    it("preserves exact costs when canonical model coverage is incomplete", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        model: "claude",
                        paid: -100,
                    }),
                ],
                opPollen: [
                    pollen({
                        model: "claude",
                        cost_paid: 50,
                    }),
                    pollen({
                        model: "nova",
                        cost_paid: 50,
                    }),
                ],
            }),
        );

        const claude = row.models.find(
            (model) => model.model === "anthropic/claude-sonnet-4.6",
        );
        const nova = row.models.find(
            (model) => model.model === "amazon/nova-2-lite-v1",
        );
        if (!claude || !nova) throw new Error("models missing");
        expect(claude.providerCashUsd).toBe(100);
        expect(claude.status).toBe("allocated");
        expect(nova.providerCashUsd).toBeNull();
        expect(nova.status).toBe("unallocated");
        expect(row.providerCashUsd).toBe(100);
        expect(row.paidProviderCashUsd).toBeNull();
    });

    it("separates unmapped labels from model-less costs without changing exact matches", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -40, credit: -10 }),
                    cloud({ model: "Provider Claude Label", paid: -20 }),
                    cloud({ model: "", credit: -30 }),
                ],
                opPollen: [
                    pollen({ model: "claude", cost_paid: 30, price_paid: 60 }),
                    pollen({ model: "nova", cost_paid: 70, price_paid: 80 }),
                ],
            }),
        );
        expect(
            row.models.find((m) => m.model === "anthropic/claude-sonnet-4.6"),
        ).toMatchObject({
            status: "allocated",
            providerCashUsd: 40,
            providerCreditUsd: 10,
        });
        expect(
            row.models.find((m) => m.model === "amazon/nova-2-lite-v1"),
        ).toMatchObject({
            status: "unallocated",
            providerCashUsd: null,
        });
        expect(
            row.models.find((m) => m.model === "Needs model mapping"),
        ).toMatchObject({
            status: "needs mapping",
            providerCashUsd: 20,
            providerCreditUsd: 0,
        });
        expect(
            row.models.find((m) => m.model === "Missing cost breakdown"),
        ).toMatchObject({
            status: "missing breakdown",
            providerCashUsd: 0,
            providerCreditUsd: 30,
        });
        expect(
            row.models.reduce((sum, m) => sum + (m.providerUsageUsd ?? 0), 0),
        ).toBe(100);
        expect(row.providerUsageUsd).toBe(100);
        expect(row.netCashContributionUsd).toBe(80);
    });

    it("joins provider labels through the registry label table", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "azure",
                        model: "Kontext Pro glbl Images",
                        paid: -40,
                    }),
                    cloud({
                        vendor: "azure",
                        model: "Image 2 img opt Gl 1M Tokens",
                        paid: -60,
                    }),
                    cloud({
                        vendor: "azure",
                        model: "Image 2 txt inp Gl 1M Tokens",
                        paid: -10,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "azure",
                        model: "kontext",
                        cost_paid: 30,
                    }),
                    pollen({
                        vendor: "azure",
                        model: "gpt-image-2",
                        cost_paid: 60,
                    }),
                ],
            }),
        );

        expect(
            row.models.find(
                (m) => m.model === "black-forest-labs/flux.1-kontext-pro",
            ),
        ).toMatchObject({
            status: "allocated",
            providerCashUsd: 40,
        });
        expect(
            row.models.find((m) => m.model === "openai/gpt-image-2"),
        ).toMatchObject({ status: "allocated", providerCashUsd: 70 });
        expect(row.models).toHaveLength(2);
    });

    it("does not join a registry alias that is not a reviewed label", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [cloud({ model: "claude-opus", paid: -50 })],
                opPollen: [pollen({ model: "claude-large", cost_paid: 45 })],
            }),
        );

        expect(
            row.models.find((m) => m.model === "claude-large"),
        ).toMatchObject({ status: "unallocated", providerCashUsd: null });
        expect(
            row.models.find((m) => m.model === "Needs model mapping"),
        ).toMatchObject({ status: "needs mapping", providerCashUsd: 50 });
    });

    it("keeps a historical metered model ID apart from the model today's registry aliases it to", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "azure",
                        model: "gpt-realtime-2 Audio opt Gl 1M Tokens",
                        paid: -9,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "azure",
                        model: "gpt-realtime-2",
                        cost_paid: 8,
                    }),
                    pollen({
                        vendor: "azure",
                        model: "gpt-realtime-2.1",
                        cost_paid: 5,
                    }),
                ],
            }),
        );

        expect(
            row.models.find((m) => m.model === "openai/gpt-realtime-2"),
        ).toMatchObject({ status: "allocated", providerCashUsd: 9 });
        expect(
            row.models.find((m) => m.model === "openai/gpt-realtime-2.1"),
        ).toMatchObject({ status: "unallocated", providerCashUsd: null });
    });

    it("joins a retired model id that the registry no longer lists but the usage ledger still names", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "anthropic",
                        model: "claude-legacy",
                        paid: -9,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "anthropic",
                        model: "claude-legacy",
                        cost_paid: 8,
                    }),
                ],
            }),
        );

        expect(row.models).toEqual([
            expect.objectContaining({
                model: "claude-legacy",
                status: "allocated",
                providerCashUsd: 9,
            }),
        ]);
    });

    it("keeps separately metered model IDs apart and splits them by ledger SKU", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "google",
                        model: "veo-3-fast",
                        resource_sku: "Veo 3 Fast 720p Audio Video Generation ",
                        paid: -100,
                    }),
                    cloud({
                        vendor: "google",
                        model: "veo-3-fast",
                        resource_sku: "Veo 3 Fast 1080p Audio Video Generation",
                        paid: -6,
                    }),
                ],
                opPollen: [
                    pollen({ vendor: "google", model: "veo", cost_paid: 80 }),
                    pollen({
                        vendor: "google",
                        model: "veo-1080p",
                        cost_paid: 5,
                    }),
                ],
            }),
        );

        expect(
            row.models.find((m) => m.model === "google/veo-3-fast"),
        ).toMatchObject({
            status: "allocated",
            pollenMeterUsd: 80,
            providerCashUsd: 100,
        });
        expect(row.models.find((m) => m.model === "veo-1080p")).toMatchObject({
            status: "allocated",
            pollenMeterUsd: 5,
            providerCashUsd: 6,
        });
        expect(row.models).toHaveLength(2);
    });

    it("joins a label that serves several metered models as one grouped row", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "elevenlabs",
                        model: "eleven_v3",
                        paid: -100,
                    }),
                    cloud({
                        vendor: "elevenlabs",
                        model: "music_v2",
                        paid: -50,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "elevenlabs",
                        model: "elevenlabs",
                        cost_paid: 90,
                    }),
                    pollen({
                        vendor: "elevenlabs",
                        model: "eleven-dialogue",
                        cost_paid: 5,
                    }),
                    pollen({
                        vendor: "elevenlabs",
                        model: "elevenmusic",
                        cost_paid: 50,
                    }),
                ],
            }),
        );

        expect(
            row.models.find((m) => m.model === "elevenlabs/music-v2"),
        ).toMatchObject({ status: "allocated", providerCashUsd: 50 });
        expect(row.models.map((m) => m.model).sort()).toEqual([
            "elevenlabs/eleven-v3 + elevenlabs/eleven-v3:dialogue",
            "elevenlabs/music-v2",
        ]);
        expect(
            row.models.find(
                (m) =>
                    m.model ===
                    "elevenlabs/eleven-v3 + elevenlabs/eleven-v3:dialogue",
            ),
        ).toMatchObject({
            status: "allocated",
            members: ["elevenlabs/eleven-v3", "elevenlabs/eleven-v3:dialogue"],
            providerCashUsd: 100,
            pollenMeterUsd: 95,
            lines: [{ label: "eleven_v3", usd: 100 }],
        });
        expect(
            row.models.reduce((sum, m) => sum + (m.providerUsageUsd ?? 0), 0),
        ).toBe(150);
        expect(row.buckets.allocatedUsd).toBe(150);
    });

    it("shows one grouped row per upstream and folds a member's own lines into it", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "azure",
                        model: "5.5 ShortCo opt Gl 1M Tokens",
                        paid: -100,
                    }),
                    cloud({
                        vendor: "azure",
                        model: "5.5 ShortCo inp Gl 1M Tokens",
                        paid: -50,
                    }),
                    cloud({
                        entry_id: "cloud-test-own",
                        vendor: "azure",
                        model: "openai-large",
                        paid: -30,
                    }),
                    cloud({
                        vendor: "azure",
                        model: "Kontext Pro glbl Images",
                        paid: -20,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "azure",
                        model: "openai-large",
                        cost_paid: 120,
                        price_paid: 240,
                    }),
                    pollen({
                        vendor: "azure",
                        model: "midijourney-large",
                        cost_paid: 5,
                        price_paid: 10,
                    }),
                    pollen({
                        vendor: "azure",
                        model: "kontext",
                        cost_paid: 20,
                    }),
                ],
            }),
        );

        expect(row.models.map((m) => m.model).sort()).toEqual([
            "black-forest-labs/flux.1-kontext-pro",
            "openai/gpt-5.5 + pollinations/midijourney-large",
        ]);
        expect(
            row.models.find(
                (m) =>
                    m.model ===
                    "openai/gpt-5.5 + pollinations/midijourney-large",
            ),
        ).toMatchObject({
            status: "allocated",
            members: ["openai/gpt-5.5", "pollinations/midijourney-large"],
            providerCashUsd: 180,
            pollenMeterUsd: 125,
            paidPollenUsd: 250,
            lines: [
                { label: "5.5 ShortCo opt Gl 1M Tokens", usd: 100 },
                { label: "5.5 ShortCo inp Gl 1M Tokens", usd: 50 },
                { label: "openai/gpt-5.5", usd: 30 },
            ],
        });
        expect(row.buckets).toEqual({
            allocatedUsd: 200,
            missingBreakdownUsd: 0,
            needsMappingUsd: 0,
            providerOnlyUsd: 0,
        });
    });

    it("sums the residual buckets across vendor months", () => {
        const rows = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -40 }),
                    cloud({ model: "", paid: -30 }),
                    cloud({ vendor: "modal", model: "mystery", paid: -5 }),
                ],
                opPollen: [pollen({ model: "claude", cost_paid: 35 })],
            }),
        );

        expect(modelReconcileSummary(rows).buckets).toEqual({
            allocatedUsd: 40,
            missingBreakdownUsd: 30,
            needsMappingUsd: 5,
            providerOnlyUsd: 0,
        });
    });

    it("joins a shared label directly when only one of its models was metered that month", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "elevenlabs",
                        model: "eleven_v3",
                        paid: -100,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "elevenlabs",
                        model: "elevenlabs",
                        cost_paid: 90,
                    }),
                ],
            }),
        );

        expect(row.models).toEqual([
            expect.objectContaining({
                model: "elevenlabs/eleven-v3",
                status: "allocated",
                providerCashUsd: 100,
            }),
        ]);
    });

    it("never merges two provider meters through a metered model ID that switched upstream mid-month", () => {
        // June 2026: claude-large ran on Opus 4.6 until the 17th and on Opus 4.8
        // after. Each meter stays its own row; the switching id is shown apart.
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "aws",
                        model: "claude-opus-4-6",
                        start: "2026-06-01 00:00:00",
                        end: "2026-07-01 00:00:00",
                        credit: -1000,
                    }),
                    cloud({
                        entry_id: "cloud-test-2",
                        vendor: "aws",
                        model: "claude-opus-4-8",
                        start: "2026-06-01 00:00:00",
                        end: "2026-07-01 00:00:00",
                        credit: -700,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "aws",
                        month: "2026-06",
                        model: "claude-large",
                        cost_paid: 900,
                    }),
                    pollen({
                        vendor: "aws",
                        month: "2026-06",
                        model: "claude-opus-4.6",
                        cost_paid: 5,
                    }),
                    pollen({
                        vendor: "aws",
                        month: "2026-06",
                        model: "claude-opus-4.8",
                        cost_paid: 600,
                    }),
                ],
            }),
        );

        expect(row.models.map((m) => m.model).sort()).toEqual([
            "anthropic/claude-opus-4.8 + claude-large",
            "claude-large",
            "claude-large + anthropic/claude-opus-4.6",
        ]);
        expect(
            row.models.find(
                (m) => m.model === "claude-large + anthropic/claude-opus-4.6",
            ),
        ).toMatchObject({
            status: "ambiguous allocation",
            providerCreditUsd: 1000,
            pollenMeterUsd: 5,
        });
        expect(
            row.models.find(
                (m) => m.model === "anthropic/claude-opus-4.8 + claude-large",
            ),
        ).toMatchObject({
            status: "ambiguous allocation",
            providerCreditUsd: 700,
            pollenMeterUsd: 600,
        });
        expect(
            row.models.find((m) => m.model === "claude-large"),
        ).toMatchObject({
            status: "unallocated",
            pollenMeterUsd: 900,
            providerUsageUsd: null,
        });
    });

    it("keeps a mapped cost visible while unmatched usage and margin remain unknown", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "azure",
                        model: "Flex Megapixel",
                        paid: -5,
                    }),
                    cloud({
                        vendor: "azure",
                        model: "Kontext Pro glbl Images",
                        paid: -20,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "azure",
                        model: "kontext",
                        cost_paid: 20,
                    }),
                ],
            }),
        );

        expect(
            row.models.find((m) => m.model === "black-forest-labs/flux.2-flex"),
        ).toMatchObject({
            status: "missing usage",
            providerCashUsd: 5,
            pollenMeterUsd: null,
            paidPollenUsd: null,
            questPollenUsd: null,
            netCashContributionUsd: null,
        });
        expect(
            row.models.reduce((sum, m) => sum + (m.providerUsageUsd ?? 0), 0),
        ).toBe(25);
        expect(row.buckets).toMatchObject({
            allocatedUsd: 25,
            providerOnlyUsd: 0,
        });
    });

    it("shows a reviewed label with no metered model as provider only", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "replicate",
                        model: "topazlabs/image-upscale",
                        paid: -5,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "replicate",
                        model: "seedance-2.0",
                        cost_paid: 20,
                    }),
                ],
            }),
        );

        expect(
            row.models.find((m) => m.model === "topazlabs/image-upscale"),
        ).toMatchObject({ status: "provider only", providerCashUsd: 5 });
    });

    it("drops a zero-cost ledger line instead of showing it as provider only", () => {
        // A corrected fact re-appended with credit 0 and paid 0 records no
        // usage; it must not surface as a residual row.
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "pointsflyer",
                        model: "gptimage",
                        credit: 0,
                        paid: 0,
                    }),
                    cloud({
                        entry_id: "cloud-test-2",
                        vendor: "pointsflyer",
                        model: "gpt-5.4-nano",
                        credit: -5,
                    }),
                ],
                opPollen: [
                    pollen({
                        vendor: "pointsflyer",
                        model: "gpt-5.4-nano",
                        cost_paid: 5,
                    }),
                ],
            }),
        );

        expect(row.models.map((m) => m.model)).toEqual(["gpt-5.4-nano"]);
        expect(row.buckets.providerOnlyUsd).toBe(0);
    });

    it("identifies paid and quest credit spent on credit-funded usage", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -25, credit: -75 }),
                ],
                opPollen: [
                    pollen({
                        cost_paid: 60,
                        cost_quests: 40,
                        price_paid: 120,
                        price_quests: 80,
                        byop_paid: 20,
                    }),
                ],
            }),
        );

        expect(row.paidPollenOnCreditsUsd).toBe(90);
        expect(row.questPollenOnCreditsUsd).toBe(60);
        expect(row.paidProviderCashUsd).toBe(15);
        expect(row.questProviderCashUsd).toBe(10);
        expect(row.paidProviderCreditUsd).toBe(45);
        expect(row.questProviderCreditUsd).toBe(30);
        expect(row.paidContributionUsd).toBe(85);
        expect(row.questCashSubsidyUsd).toBe(10);
        expect(row.netCashContributionUsd).toBe(75);

        const summary = modelReconcileSummary([row]);
        expect(summary.paidPollenOnCreditsUsd).toBe(90);
        expect(summary.questPollenOnCreditsUsd).toBe(60);
        expect(summary.paidContributionUsd).toBe(85);
        expect(summary.questCashSubsidyUsd).toBe(10);
        expect(summary.netCashContributionUsd).toBe(75);
    });

    it("allocates each month separately instead of blending periods", () => {
        const rows = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ paid: -100 }),
                    cloud({
                        start: "2026-08-01 00:00:00",
                        end: "2026-09-01 00:00:00",
                        paid: -300,
                    }),
                ],
                opPollen: [
                    pollen({ cost_paid: 50 }),
                    pollen({ month: "2026-08", cost_paid: 300 }),
                ],
            }),
        );

        expect(rows).toHaveLength(2);
        expect(rows.find((row) => row.month === "2026-07")?.meterGapUsd).toBe(
            50,
        );
        expect(rows.find((row) => row.month === "2026-08")?.meterGapUsd).toBe(
            0,
        );
    });

    it("keeps missing provider data unknown instead of turning it into zero", () => {
        const [row] = modelReconcileRows(
            data({ opPollen: [pollen({ cost_paid: 25, price_paid: 30 })] }),
        );

        expect(row.status).toBe("credit usage only");
        expect(row.providerCashUsd).toBeNull();
        expect(row.providerCreditUsd).toBeNull();
        expect(row.meterGapUsd).toBeNull();
        expect(row.paidPollenOnCreditsUsd).toBeNull();
        expect(row.netCashContributionUsd).toBeNull();
        expect(row.models[0].status).toBe("missing provider");
    });

    it("shows provider usage without credit usage as needing a mapping", () => {
        const [row] = modelReconcileRows(
            data({ vendorLedger: [cloud({ vendor: "modal", paid: -42 })] }),
        );

        expect(row.status).toBe("provider only");
        expect(row.pollenMeterUsd).toBeNull();
        expect(row.providerUsageUsd).toBe(42);
        expect(row.models).toEqual([
            expect.objectContaining({
                model: "Needs model mapping",
                status: "needs mapping",
                providerCashUsd: 42,
            }),
        ]);
    });

    it("keeps provider usage unallocated when the metered cost weights are zero", () => {
        const [row] = modelReconcileRows(
            data({
                vendorLedger: [cloud({ paid: -20, credit: -80 })],
                opPollen: [
                    pollen({
                        cost_paid: 0,
                        cost_quests: 0,
                        price_paid: 50,
                        price_quests: 10,
                    }),
                ],
            }),
        );

        expect(row.status).toBe("both sources");
        expect(row.paidProviderCashUsd).toBeNull();
        expect(row.questProviderCashUsd).toBeNull();
        expect(row.paidPollenOnCreditsUsd).toBe(40);
        expect(row.questPollenOnCreditsUsd).toBe(8);
        expect(row.paidContributionUsd).toBeNull();
        expect(row.questCashSubsidyUsd).toBeNull();
        expect(row.netCashContributionUsd).toBe(30);
        expect(row.models).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    model: "anthropic/claude-sonnet-4.6",
                    status: "unallocated",
                }),
                expect.objectContaining({
                    model: "Needs model mapping",
                    providerCashUsd: 20,
                    providerCreditUsd: 80,
                }),
            ]),
        );
    });

    it("ignores infrastructure and grant awards but preserves paid refunds", () => {
        const rows = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ vendor: "azure", credit: 10_000 }),
                    cloud({ vendor: "cloudflare", type: "infra", paid: -50 }),
                    cloud({ vendor: "aws", paid: -100 }),
                    cloud({ vendor: "aws", paid: 10, source: "refund" }),
                ],
                opPollen: [pollen({ cost_paid: 90, price_paid: 100 })],
            }),
        );

        expect(rows).toHaveLength(1);
        expect(rows[0].providerCashUsd).toBe(90);
        expect(rows[0].meterGapUsd).toBe(0);
    });

    it("counts a source gap only when credit usage has no provider data", () => {
        const rows = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -50 }),
                    // Provider cost with no credit usage is a normal cost, not a gap.
                    cloud({
                        vendor: "mistral",
                        model: "mistral-ocr",
                        paid: -9,
                    }),
                ],
                opPollen: [
                    pollen({ cost_paid: 40, price_paid: 60 }),
                    pollen({ vendor: "openai", cost_paid: 10 }),
                ],
            }),
        );
        const summary = modelReconcileSummary(rows);

        expect(summary.providerMonths).toBe(3);
        expect(summary.missingSideProviderMonths).toBe(1);
        expect(summary.pollenOnlyMeterUsd).toBe(10);
        expect(summary.providerOnlyUsageUsd).toBe(9);
    });

    it("filters after preserving month-provider grain and summarizes holes", () => {
        const rows = modelReconcileRows(
            data({
                vendorLedger: [
                    cloud({ model: "claude", paid: -50 }),
                    cloud({ vendor: "modal", paid: -20 }),
                ],
                opPollen: [
                    pollen({ cost_paid: 40, price_paid: 60 }),
                    pollen({ vendor: "openai", cost_paid: 10 }),
                ],
            }),
        );
        const visible = visibleModelReconcileRows({
            rows,
            month: "2026-07",
            vendor: ["aws", "openai"],
        });
        const summary = modelReconcileSummary(visible);

        expect(visible.map((row) => row.vendor)).toEqual(["aws", "openai"]);
        expect(summary.providerMonths).toBe(2);
        expect(summary.missingSideProviderMonths).toBe(1);
        expect(summary.paidPollenUsd).toBe(60);
        expect(summary.questPollenUsd).toBe(0);
        expect(summary.retainedPaidUsd).toBe(60);
        expect(summary.pollenMeterUsd).toBe(50);
        expect(summary.providerUsageUsd).toBe(50);
        expect(summary.meterGapUsd).toBe(10);
        expect(summary.paidPollenOnCreditsUsd).toBe(0);
        expect(summary.questPollenOnCreditsUsd).toBe(0);
        expect(summary.paidContributionUsd).toBe(10);
        expect(summary.questCashSubsidyUsd).toBe(0);
        expect(summary.netCashContributionUsd).toBe(10);
        expect(summary.pollenOnlyMeterUsd).toBe(10);
    });
});

describe("assignedSharePct", () => {
    it("is the assigned share of every bucket, grouped rows included", () => {
        expect(
            assignedSharePct({
                allocatedUsd: 995,
                missingBreakdownUsd: 3,
                needsMappingUsd: 0,
                providerOnlyUsd: 2,
            }),
        ).toBeCloseTo(99.5, 6);
    });

    it("is null when there is no provider cost to assign", () => {
        expect(
            assignedSharePct({
                allocatedUsd: 0,
                missingBreakdownUsd: 0,
                needsMappingUsd: 0,
                providerOnlyUsd: 0,
            }),
        ).toBeNull();
    });
});
