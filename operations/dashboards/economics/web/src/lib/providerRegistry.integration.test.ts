import { describe, expect, it } from "vitest";
import {
    getModels,
    getRegistryModelDefinition,
} from "../../../../../../shared/registry/registry";
import { PRIVATE_CONFIG_FIXTURE } from "../fixtures";
import type {
    Data,
    OpPollenRow,
    OpTransactionRow,
    VendorLedgerRow,
} from "../types";
import { CATEGORY_IDS } from "./categories";
import { isDatedRules } from "./modelIdentity";
import {
    activeProviderAccounts,
    CANONICAL_MODEL_RENAMES,
    canonicalProvider,
    canonicalProviderAccountId,
    cashOnlyTransaction,
    collectProviderObservations,
    initializeProviderRegistry,
    ledgerCategory,
    meterDriftExplanation,
    missingProviderMappings,
    normalizeProviderName,
    POLLEN_VENDOR_OVERRIDES,
    PROVIDER_REGISTRY,
    pollenWitnessExplanation,
    providerCheckExplanation,
    providerMeteringBasis,
    providerReviewRows,
    RETIRED_MODELS,
    resolveProvider,
} from "./providerRegistry";

const transaction = (
    overrides: Partial<OpTransactionRow> = {},
): OpTransactionRow => ({
    entry_id: "wise-test",
    kind: "transaction",
    source: "wise",
    date: "2026-07-10",
    vendor: "aws",
    category: "cloud",
    amount: -10,
    currency: "USD",
    description: "",
    evidence: "",
    recorded_at: "2026-08-01 00:00:00",
    ...overrides,
});

const cloud = (overrides: Partial<VendorLedgerRow> = {}): VendorLedgerRow => ({
    entry_id: "cloud-test",
    source: "api",
    vendor: "aws",
    type: "inference",
    start: "2026-07-01 00:00:00",
    end: "2026-08-01 00:00:00",
    credit: 0,
    paid: -10,
    currency: "USD",
    resource_id: "",
    resource_name: "",
    resource_sku: "",
    resource_count: 1,
    model: "",
    evidence:
        "https://drive.google.com/file/d/provider-statement/view?usp=drivesdk",
    recorded_at: "2026-08-01 00:00:00",
    ...overrides,
});

const pollen = (overrides: Partial<OpPollenRow> = {}): OpPollenRow => ({
    source: "tinybird",
    month: "2026-07",
    vendor: "bedrock",
    model: "claude",
    currency: "POLLEN",
    cost_paid: 10,
    cost_quests: 0,
    price_paid: 10,
    price_quests: 0,
    byop_paid: 0,
    byop_quests: 0,
    model_paid: 0,
    model_quests: 0,
    requests_paid: 1,
    requests_quests: 0,
    ...overrides,
});

const data = (overrides: Partial<Data> = {}): Data => ({
    opTransactions: [],
    vendorLedger: [],
    opPollen: [],
    ...overrides,
});

describe("provider registry", () => {
    it("rejects invalid or incomplete Drive definitions without replacing the loaded catalog", () => {
        const before = resolveProvider("aws");
        const document = JSON.parse(
            process.env.ECONOMICS_VENDOR_DETAILS ?? "null",
        );
        expect(() =>
            initializeProviderRegistry({ version: 1, providers: [] }),
        ).toThrow("incomplete");
        const invalid = structuredClone(document);
        invalid.providers[0].category = "made-up-category";
        expect(() => initializeProviderRegistry(invalid)).toThrow(
            "invalid definition",
        );
        const duplicate = structuredClone(document);
        duplicate.providers.push(duplicate.providers[0]);
        expect(() => initializeProviderRegistry(duplicate)).toThrow(
            "invalid definition",
        );
        const mixed = structuredClone(document);
        mixed.providers[0].modelLabels = {};
        expect(() => initializeProviderRegistry(mixed)).toThrow(
            "invalid definition",
        );
        expect(resolveProvider("aws")).toBe(before);
    });
    it("keeps every canonical ID and alias unique", () => {
        const names = PROVIDER_REGISTRY.flatMap((provider) => [
            provider.id,
            ...provider.aliases,
        ]).map(normalizeProviderName);

        expect(new Set(names).size).toBe(names.length);
    });

    it("gives every vendor one reviewed business category", () => {
        const categories = new Set<string>([...CATEGORY_IDS, "uncategorized"]);
        for (const provider of PROVIDER_REGISTRY) {
            expect(categories.has(provider.category)).toBe(true);
            for (const rule of provider.cashRules ?? []) {
                expect(categories.has(rule.category)).toBe(true);
                expect(rule.category).not.toBe("uncategorized");
                expect(
                    (rule.match?.length ?? 0) > 0 ||
                        (rule.equals?.length ?? 0) > 0 ||
                        rule.inflow === true,
                ).toBe(true);
                for (const needle of rule.match ?? []) {
                    expect(needle).toBe(needle.trim().toLowerCase());
                }
            }
            if (provider.runwayLine != null) {
                expect(provider.runwayLine.trim().length).toBeGreaterThan(0);
            }
        }
        // Compute and infrastructure providers keep their business category.
        expect(resolveProvider("aws")?.category).toBe("compute");
        expect(resolveProvider("cloudflare")?.category).toBe("infrastructure");
        expect(resolveProvider("tinybird")?.category).toBe("infrastructure");
        expect(resolveProvider("google-workspace")?.category).toBe(
            "operations",
        );
        expect(resolveProvider("deel")?.category).toBe("payroll");
    });

    it("marks cash-only movements by vendor or by cash rule", () => {
        const movement = (
            vendor: string,
            description: string,
            amount: number,
        ) => ({ vendor, description, amount });
        expect(
            cashOnlyTransaction(
                movement("github", "GitHub Sponsors payout", 2),
            ),
        ).toBe(true);
        expect(
            cashOnlyTransaction(movement("github", "GitHub Enterprise", -200)),
        ).toBe(false);
        expect(cashOnlyTransaction(movement("wise", "Wise cashback", 3))).toBe(
            true,
        );
        expect(cashOnlyTransaction(movement("wise", "Wise fee", -3))).toBe(
            false,
        );
        expect(
            cashOnlyTransaction(movement("thomas-haferlach", "Refund", -100)),
        ).toBe(true);
        expect(cashOnlyTransaction(movement("google", "Google", -50))).toBe(
            false,
        );
    });

    it("uses explicit ledger categories and registry categories for subscriptions and adjustments only", () => {
        expect(ledgerCategory({ vendor: "aws", type: "inference" })).toBe(
            "compute",
        );
        expect(ledgerCategory({ vendor: "aws", type: "gpu" })).toBe("compute");
        expect(ledgerCategory({ vendor: "tinybird", type: "infra" })).toBe(
            "infrastructure",
        );
        expect(ledgerCategory({ vendor: "github", type: "subscription" })).toBe(
            "operations",
        );
        expect(
            ledgerCategory({
                vendor: "google-workspace",
                type: "subscription",
            }),
        ).toBe("operations");
        expect(ledgerCategory({ vendor: "aws", type: "balance" })).toBe(
            "uncategorized",
        );
        expect(
            ledgerCategory({ vendor: "never-seen", type: "subscription" }),
        ).toBe("uncategorized");
        expect(ledgerCategory({ vendor: "retell", type: "subscription" })).toBe(
            "compute",
        );
        expect(ledgerCategory({ vendor: "google", type: "adjustment" })).toBe(
            "compute",
        );
        expect(
            ledgerCategory({ vendor: "google", type: "infrastructure" }),
        ).toBe("infrastructure");
        expect(ledgerCategory({ vendor: "google", type: "unknown" })).toBe(
            "uncategorized",
        );
    });

    it("classifies every provider by how its bill should reconcile to credit usage", () => {
        const allowed = new Set([
            "direct",
            "capacity",
            "mixed",
            "internal",
            "not_applicable",
        ]);
        for (const provider of PROVIDER_REGISTRY) {
            expect(allowed.has(provider.meteringBasis)).toBe(true);
            if (provider.meteringBasis === "internal") {
                expect(provider.monthlyReview).toBe(false);
            }
        }

        expect(providerMeteringBasis("perplexity")).toBe("direct");
        expect(providerMeteringBasis("lambda")).toBe("capacity");
        expect(providerMeteringBasis("bedrock")).toBe("mixed");
        expect(providerMeteringBasis("inferenceport")).toBe("direct");
        expect(providerMeteringBasis("new-provider")).toBe("unmapped");
    });

    it("maps every reviewed provider label to a registry or retired model id", () => {
        const current = new Set<string>(getModels());
        const known = new Set<string>([
            ...getModels().flatMap((id) => [
                id,
                ...getRegistryModelDefinition(id).aliases,
            ]),
            ...RETIRED_MODELS,
        ]);
        for (const retired of RETIRED_MODELS) {
            expect(current.has(retired), retired).toBe(false);
        }
        let entries = 0;
        for (const provider of PROVIDER_REGISTRY) {
            for (const [label, target] of Object.entries(
                provider.modelLabels ?? {},
            )) {
                entries += 1;
                expect(label.trim()).toBe(label);
                expect(label).not.toBe("");
                const rules = isDatedRules(target)
                    ? target
                    : [{ model: target }];
                for (const rule of rules) {
                    for (const bound of [rule.from, rule.until]) {
                        if (bound != null)
                            expect(bound).toMatch(/^\d{4}-\d{2}$/);
                    }
                    if (rule.model === null) continue;
                    const targets = Array.isArray(rule.model)
                        ? rule.model
                        : [rule.model];
                    expect(new Set(targets).size).toBe(targets.length);
                    expect(targets.length).toBeGreaterThanOrEqual(
                        Array.isArray(rule.model) ? 2 : 1,
                    );
                    for (const model of targets) {
                        expect(
                            known.has(model),
                            `${provider.id}: ${label}`,
                        ).toBe(true);
                    }
                }
            }
        }

        expect(entries).toBeGreaterThan(0);
        expect(resolveProvider("azure")?.modelLabels).toMatchObject({
            "Kontext Pro glbl Images": "kontext",
            "gpt-realtime-2 Audio opt Gl 1M Tokens": "gpt-realtime-2",
        });
        expect(resolveProvider("elevenlabs")?.modelLabels).toMatchObject({
            eleven_v3: ["elevenlabs", "eleven-dialogue"],
        });
    });

    it("keeps every reviewed usage vendor override bounded and canonical", () => {
        expect(POLLEN_VENDOR_OVERRIDES.length).toBeGreaterThan(0);
        for (const override of POLLEN_VENDOR_OVERRIDES) {
            expect(resolveProvider(override.vendor)?.id).toBe(override.vendor);
            expect(resolveProvider(override.to)?.id).toBe(override.to);
            expect(override.model).not.toBe("");
            expect(override.from).toMatch(/^\d{4}-\d{2}$/);
            expect(override.until).toMatch(/^\d{4}-\d{2}$/);
            expect(override.until >= override.from).toBe(true);
            expect(override.evidence.length).toBeGreaterThan(20);
        }
    });

    it("starts monthly checks with the first active account and retains earlier observed activity", () => {
        const provider = resolveProvider("e2b");
        if (!provider?.accounts?.length)
            throw new Error("E2B accounts missing");
        const firstMonth = provider.accounts
            .map((account) => account.activeFrom)
            .sort()[0];
        const before = new Date(`${firstMonth}-01T00:00:00Z`);
        before.setUTCMonth(before.getUTCMonth() - 1);
        const previousMonth = before.toISOString().slice(0, 7);
        const seed = cloud({ start: `${previousMonth}-01 00:00:00` });
        expect(
            providerReviewRows(data({ vendorLedger: [seed] })).some(
                (row) => row.provider === "e2b",
            ),
        ).toBe(false);
        expect(
            providerReviewRows(
                data({
                    vendorLedger: [
                        cloud({
                            start: `${firstMonth}-01 00:00:00`,
                        }),
                    ],
                }),
            ).find((row) => row.provider === "e2b"),
        ).toMatchObject({
            month: firstMonth,
            monthlyReview: true,
        });
        expect(
            providerReviewRows(
                data({
                    vendorLedger: [
                        {
                            ...seed,
                            vendor: "e2b",
                            evidence: "",
                        },
                    ],
                }),
            ).find((row) => row.provider === "e2b"),
        ).toMatchObject({
            month: previousMonth,
            monthlyReview: true,
            sources: ["cloud"],
        });
    });

    it("resolves manually approved aliases and leaves unknown names visible", () => {
        expect(resolveProvider(" BedRock ")?.id).toBe("aws");
        expect(canonicalProvider("aws-bedrock")).toBe("aws");
        expect(canonicalProvider("azure-2")).toBe("azure");
        expect(canonicalProvider("vastai")).toBe("vast");
        expect(canonicalProvider("New-Provider")).toBe("new-provider");
        expect(resolveProvider("new-provider")).toBeUndefined();
    });

    it("keeps account IDs unique within a provider and applies lifecycle months", () => {
        for (const provider of PROVIDER_REGISTRY) {
            if (provider.activeFrom != null) {
                expect(provider.activeFrom).toMatch(/^\d{4}-\d{2}$/);
            }
            if (provider.activeTo != null) {
                expect(provider.activeTo).toMatch(/^\d{4}-\d{2}$/);
                expect(provider.activeTo >= (provider.activeFrom ?? "")).toBe(
                    true,
                );
            }
            const accountIds = (provider.accounts ?? []).map(
                (account) => account.id,
            );
            expect(new Set(accountIds).size).toBe(accountIds.length);
            const accountNames = (provider.accounts ?? []).flatMap(
                (account) => [account.id, ...(account.aliases ?? [])],
            );
            expect(new Set(accountNames).size).toBe(accountNames.length);
        }

        const cloudflare = resolveProvider("cloudflare");
        expect(cloudflare).toBeDefined();
        if (!cloudflare) throw new Error("Cloudflare is not registered");
        expect(
            activeProviderAccounts(cloudflare, "2026-06").map(
                (account) => account.id,
            ),
        ).toEqual(["pollinations", "myceli"]);
        expect(
            activeProviderAccounts(cloudflare, "2026-07").map(
                (account) => account.id,
            ),
        ).toEqual(["myceli"]);

        const exa = resolveProvider("exa");
        expect(exa).toBeDefined();
        if (!exa) throw new Error("Exa is not registered");
        expect(activeProviderAccounts(exa, "2026-08")).toEqual([
            expect.objectContaining({ id: "elliot@myceli.ai" }),
        ]);

        const e2b = resolveProvider("e2b");
        expect(e2b).toBeDefined();
        if (!e2b) throw new Error("E2B is not registered");
        expect(activeProviderAccounts(e2b, "2026-08")).toEqual([
            expect.objectContaining({
                id: "da33283c-f2bf-414e-87e3-ab8e20cffc46",
            }),
        ]);

        const regolo = resolveProvider("regolo");
        expect(regolo).toBeDefined();
        if (!regolo) throw new Error("Regolo.ai is not registered");
        expect(activeProviderAccounts(regolo, "2026-08")).toEqual([
            expect.objectContaining({ id: "thomash@pollinations.ai" }),
        ]);
        expect(regolo.access).toEqual([
            expect.objectContaining({
                workspace: "myceli.ai",
                accountId: "thomash@pollinations.ai",
                loginEmail: "thomash@pollinations.ai",
            }),
        ]);

        const azure = resolveProvider("azure");
        expect(azure).toBeDefined();
        expect(
            canonicalProviderAccountId(
                azure,
                "7725a3f5-6483-4079-ba51-a317aa4fc09e",
            ),
        ).toBe(
            "d6c5b3e7-63ac-515a-8674-de5afbaec90d:d9f4ee4f-6add-42d1-ad32-b0cf92f726f4_2019-05-31",
        );

        expect(canonicalProviderAccountId(e2b, "elliots-project")).toBe(
            "da33283c-f2bf-414e-87e3-ab8e20cffc46",
        );

        expect(canonicalProviderAccountId(resolveProvider("assemblyai"))).toBe(
            "elliot@myceli.ai",
        );
        expect(
            canonicalProviderAccountId(resolveProvider("aws"), "202731947268"),
        ).toBe("301235909293");
        expect(
            canonicalProviderAccountId(resolveProvider("aws"), "813596885972"),
        ).toBe("301235909293");
        expect(
            canonicalProviderAccountId(
                resolveProvider("google"),
                "stellar-verve-465920-b7",
            ),
        ).toBe("0180E5-574541-B8F8FD");
        expect(
            canonicalProviderAccountId(
                resolveProvider("replicate"),
                "7c3f0021-dbe0-51b7-b809-d9ba5fd9a157",
            ),
        ).toBe("myceli-ai");

        const mistral = resolveProvider("mistral");
        expect(mistral).toBeDefined();
        if (!mistral) throw new Error("mistral is not registered");
        expect(activeProviderAccounts(mistral, "2026-09")).toHaveLength(1);

        const pausedAfterAugust = ["digitalocean", "pruna", "runpod"];
        for (const providerId of pausedAfterAugust) {
            const provider = resolveProvider(providerId);
            expect(provider).toBeDefined();
            if (!provider) throw new Error(`${providerId} is not registered`);
            expect(provider.activeTo).toBe("2026-08");
            expect(activeProviderAccounts(provider, "2026-08")).toHaveLength(1);
            expect(activeProviderAccounts(provider, "2026-09")).toEqual([]);
        }
        expect(
            providerReviewRows(data(), "2026-09")
                .map((row) => row.provider)
                .filter((provider) => pausedAfterAugust.includes(provider)),
        ).toEqual([]);
    });

    it("keeps source-backed usage evidence explanations unique and canonical", () => {
        const explanations =
            PRIVATE_CONFIG_FIXTURE.reviewNotes.pollenWitnessExplanations;
        const keys = explanations.map(
            (explanation) => `${explanation.month}|${explanation.provider}`,
        );
        expect(new Set(keys).size).toBe(keys.length);
        for (const explanation of explanations) {
            expect(resolveProvider(explanation.provider)?.id).toBe(
                explanation.provider,
            );
            expect(explanation.evidence.length).toBeGreaterThan(0);
        }

        expect(
            pollenWitnessExplanation(
                "2026-02",
                "vastai",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toMatchObject({
            provider: "vast",
            reason: "provider_attribution_transition",
        });
        expect(
            pollenWitnessExplanation(
                "2026-02",
                "pruna",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toMatchObject({
            provider: "pruna",
            reason: "unverifiable_history",
        });
    });

    it("finds historical reconciliation explanations by the renamed vendor", () => {
        const explanation = {
            ...PRIVATE_CONFIG_FIXTURE.reviewNotes.pollenWitnessExplanations[0],
            provider: "vast.ai",
        };
        expect(
            pollenWitnessExplanation(explanation.month, "vast", {
                ...PRIVATE_CONFIG_FIXTURE,
                reviewNotes: {
                    ...PRIVATE_CONFIG_FIXTURE.reviewNotes,
                    pollenWitnessExplanations: [explanation],
                },
            }),
        ).toBe(explanation);
    });

    it("keeps reviewed provider limitations unique, canonical, and archived", () => {
        const explanations =
            PRIVATE_CONFIG_FIXTURE.reviewNotes.providerCheckExplanations;
        const keys = explanations.map(
            (explanation) => `${explanation.month}|${explanation.provider}`,
        );
        expect(new Set(keys).size).toBe(keys.length);
        for (const explanation of explanations) {
            expect(resolveProvider(explanation.provider)?.id).toBe(
                explanation.provider,
            );
            expect(
                explanation.evidence.every((url) =>
                    url.startsWith("https://drive.google.com/"),
                ),
            ).toBe(true);
        }

        expect(
            providerCheckExplanation(
                "2026-03",
                "pruna",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toMatchObject({ reason: "unverifiable_history" });
        expect(
            providerCheckExplanation(
                "2026-07",
                "pruna",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toBeUndefined();
    });

    it("keeps explained meter drift unique, canonical, and archived", () => {
        const explanations =
            PRIVATE_CONFIG_FIXTURE.reviewNotes.meterDriftExplanations;
        const keys = explanations.map(
            (explanation) => `${explanation.month}|${explanation.provider}`,
        );
        expect(new Set(keys).size).toBe(keys.length);
        for (const explanation of explanations) {
            expect(resolveProvider(explanation.provider)?.id).toBe(
                explanation.provider,
            );
            expect(
                explanation.evidence.every((url) =>
                    url.startsWith("https://drive.google.com/"),
                ),
            ).toBe(true);
        }

        expect(
            meterDriftExplanation(
                "2026-03",
                "anthropic",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toMatchObject({ reason: "historical_tracking_gap" });
        expect(
            meterDriftExplanation(
                "2026-04",
                "anthropic",
                PRIVATE_CONFIG_FIXTURE,
            ),
        ).toBeUndefined();
    });
});

describe("provider observations", () => {
    it("collects provider-like Tinybird values and ignores non-cloud vendors", () => {
        const observations = collectProviderObservations(
            data({
                opTransactions: [
                    transaction({ vendor: "aws" }),
                    transaction({ vendor: "figma", category: "saas" }),
                ],
                vendorLedger: [cloud({ vendor: "aws" })],
                opPollen: [pollen({ vendor: "bedrock" })],
            }),
        );

        expect(observations).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    vendor: "aws",
                    source: "transactions",
                }),
                expect.objectContaining({
                    vendor: "aws",
                    source: "cloud",
                    dashboardChecked: true,
                }),
                expect.objectContaining({
                    vendor: "bedrock",
                    source: "pollen",
                }),
            ]),
        );
        expect(observations.some((row) => row.vendor === "figma")).toBe(false);
    });

    it("does not mistake a Wise payment for a provider check", () => {
        const [observation] = collectProviderObservations(
            data({
                opTransactions: [
                    transaction({
                        evidence:
                            "https://drive.google.com/file/d/provider-invoice/view?usp=drivesdk",
                    }),
                ],
            }),
        );

        expect(observation.dashboardChecked).toBe(false);
    });

    it("does not count a pure credit award as a monthly provider check", () => {
        const [observation] = collectProviderObservations(
            data({ vendorLedger: [cloud({ credit: 3_000, paid: 0 })] }),
        );

        expect(observation.dashboardChecked).toBe(false);
    });

    it("records a provider observation only in the row's start month", () => {
        const observations = collectProviderObservations(
            data({
                vendorLedger: [
                    cloud({
                        start: "2026-01-01 00:00:00",
                        end: "2026-08-21 00:00:00",
                        vendor: "modal",
                        account_id: "myceli-ai2",
                        paid: 0,
                    }),
                ],
            }),
        );

        expect(observations.map((row) => row.month)).toEqual(["2026-01"]);
        expect(observations.every((row) => row.dashboardChecked)).toBe(true);
    });

    it("expands an explicit verified-zero account range across its covered months", () => {
        const observations = collectProviderObservations(
            data({
                vendorLedger: [
                    cloud({
                        start: "2026-01-01 00:00:00",
                        end: "2026-08-21 00:00:00",
                        vendor: "modal",
                        account_id: "myceli-ai2",
                        credit: 0,
                        paid: 0,
                        resource_sku: "verified-zero",
                        resource_count: 0,
                    }),
                ],
            }),
        );

        expect(observations.map((row) => row.month)).toEqual([
            "2026-08",
            "2026-07",
            "2026-06",
            "2026-05",
            "2026-04",
            "2026-03",
            "2026-02",
            "2026-01",
        ]);
        expect(observations.every((row) => row.dashboardChecked)).toBe(true);
    });

    it("treats OP Cloud end timestamps as exclusive", () => {
        const observations = collectProviderObservations(
            data({
                vendorLedger: [
                    cloud({
                        start: "2026-07-01 00:00:00",
                        end: "2026-08-01 00:00:00",
                    }),
                ],
            }),
        );

        expect(observations.map((row) => row.month)).toEqual(["2026-07"]);
    });

    it("keeps provider-check completion separate from Drive archiving", () => {
        const [observation] = collectProviderObservations(
            data({
                vendorLedger: [
                    cloud({
                        evidence:
                            "dashboard export saved in data/inbox/provider.json",
                    }),
                ],
            }),
        );

        expect(observation.dashboardChecked).toBe(true);
    });

    it("canonicalizes provider account IDs before provider aggregation", () => {
        const observations = collectProviderObservations(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "cloudflare",
                        account_id: "Myceli",
                    }),
                    cloud({
                        vendor: "assemblyai",
                        account_id: "",
                    }),
                    cloud({
                        vendor: "google",
                        account_id: "stellar-verve-465920-b7",
                    }),
                ],
            }),
        );

        expect(observations).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    vendor: "cloudflare",
                    accountId: "myceli",
                }),
                expect.objectContaining({
                    vendor: "assemblyai",
                    accountId: "elliot@myceli.ai",
                }),
                expect.objectContaining({
                    vendor: "google",
                    accountId: "0180E5-574541-B8F8FD",
                }),
            ]),
        );
    });
});

describe("providerReviewRows", () => {
    it("keeps direct Novita charges separate from gateway-billed usage", () => {
        const rows = providerReviewRows(
            data({
                vendorLedger: [
                    cloud({ vendor: "novita" }),
                    cloud({ vendor: "openrouter", entry_id: "gateway-cost" }),
                ],
                opPollen: [
                    pollen({ vendor: "novita" }),
                    pollen({ vendor: "vercel" }),
                ],
            }),
            "2026-07",
        );
        expect(rows.find((row) => row.provider === "novita")).toMatchObject({
            mapped: true,
            meteringBasis: "direct",
            sources: ["cloud", "pollen"],
            observedAliases: ["novita"],
        });
        expect(
            rows.find((row) => row.provider === "openrouter")?.sources,
        ).toEqual(["cloud"]);
        expect(rows.find((row) => row.provider === "vercel")?.sources).toEqual([
            "pollen",
        ]);
        expect(
            providerReviewRows(data(), "2026-10").find(
                (row) => row.provider === "novita",
            ),
        ).toMatchObject({ dashboardChecked: false, sources: [] });
    });

    it("separates a completed historical limitation review from a check still due", () => {
        const [row] = providerReviewRows(
            data({
                privateConfig: PRIVATE_CONFIG_FIXTURE,
                vendorLedger: [
                    cloud({
                        vendor: "pruna",
                        start: "2026-03-01 00:00:00",
                        end: "2026-04-01 00:00:00",
                        evidence: "legacy provider_monthly manual row",
                    }),
                ],
            }),
            "2026-03",
        ).filter((candidate) => candidate.provider === "pruna");

        expect(row.dashboardStatus).toBe("reviewed gap");
        expect(row.checkExplanation?.reason).toBe("unverifiable_history");
    });

    it("merges aliases and separates activity gaps from quiet accounts", () => {
        const input = data({
            vendorLedger: [cloud({ vendor: "aws" })],
            opPollen: [
                pollen({ vendor: "bedrock" }),
                pollen({ vendor: "inception" }),
                pollen({ vendor: "new-provider" }),
            ],
        });
        const rows = providerReviewRows(input, "2026-07");
        const aws = rows.find((row) => row.provider === "aws");
        const inception = rows.find((row) => row.provider === "inception");
        const alibaba = rows.find((row) => row.provider === "alibaba");

        expect(aws).toMatchObject({
            mapped: true,
            meteringBasis: "mixed",
            dashboardChecked: true,
            dashboardStatus: "recorded",
            observedAliases: ["aws", "bedrock"],
            sources: ["cloud", "pollen"],
        });
        expect(inception).toMatchObject({
            mapped: true,
            dashboardChecked: false,
            dashboardStatus: "due",
            connector: "inception",
        });
        expect(alibaba).toMatchObject({
            mapped: true,
            dashboardChecked: false,
            dashboardStatus: "no activity",
            observedAliases: [],
        });
        expect(missingProviderMappings(input, "2026-07")).toEqual([
            expect.objectContaining({ provider: "new-provider" }),
        ]);
    });

    it("does not require an external dashboard for internal providers", () => {
        const [community] = providerReviewRows(
            data({ opPollen: [pollen({ vendor: "community" })] }),
            "2026-07",
        ).filter((row) => row.provider === "community");

        expect(community).toMatchObject({
            mapped: true,
            dashboardStatus: "not required",
        });
    });

    it("keeps historical review windows without checking stopped providers", () => {
        const september = providerReviewRows(data({}), "2026-09");

        expect(september.some((row) => row.provider === "inception")).toBe(
            false,
        );
        expect(september.some((row) => row.provider === "lambda")).toBe(false);

        const [reactivated] = providerReviewRows(
            data({
                opPollen: [pollen({ month: "2026-09", vendor: "inception" })],
            }),
            "2026-09",
        ).filter((row) => row.provider === "inception");
        expect(reactivated.dashboardStatus).toBe("due");
    });

    it("flags incomplete multi-account evidence without treating accounts as aliases", () => {
        const rows = providerReviewRows(
            data({
                vendorLedger: [
                    cloud({
                        vendor: "cloudflare",
                        account_id: "myceli",
                        start: "2026-06-01 00:00:00",
                    }),
                ],
            }),
            "2026-06",
        );
        const cloudflare = rows.find((row) => row.provider === "cloudflare");

        expect(cloudflare).toMatchObject({
            accountStatus: "partial",
            observedAccountIds: ["myceli"],
        });
        expect(
            cloudflare?.expectedAccounts.map((account) => account.id),
        ).toEqual(["pollinations", "myceli"]);
        expect(resolveProvider("myceli")).toBeUndefined();
    });
});

describe("historical canonical mapping contracts", () => {
    it("uses canonical provider keys, dated evidence and non-overlapping rules", () => {
        for (const [alias, target] of Object.entries(CANONICAL_MODEL_RENAMES)) {
            if (typeof target === "string") {
                expect(target, alias).toContain("/");
                continue;
            }
            for (const rule of target) {
                expect(rule.model, alias).toContain("/");
                expect(rule.evidence.length, alias).toBeGreaterThan(0);
                expect(rule.from, alias).toMatch(/^\d{4}-\d{2}$/);
                expect(rule.from <= (rule.until ?? "9999-12"), alias).toBe(
                    true,
                );
                if (rule.provider) {
                    expect(resolveProvider(rule.provider)?.id, alias).toBe(
                        rule.provider,
                    );
                }
            }
            for (let i = 0; i < target.length; i++) {
                for (const other of target.slice(i + 1)) {
                    const rule = target[i];
                    if (
                        rule.provider &&
                        other.provider &&
                        rule.provider !== other.provider
                    )
                        continue;
                    expect(
                        rule.from > (other.until ?? "9999-12") ||
                            other.from > (rule.until ?? "9999-12"),
                        alias,
                    ).toBe(true);
                }
            }
        }
    });
});
