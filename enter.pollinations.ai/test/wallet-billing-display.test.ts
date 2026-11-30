import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { BillingOverview } from "../frontend/src/backend-types.ts";
import { autoTopUpStatus } from "../frontend/src/components/pollen/auto-top-up-status.ts";
import { formatUsd } from "../frontend/src/components/pollen/format-usd.ts";
import { OutOfPollenBanner } from "../frontend/src/components/pollen/out-of-pollen-banner.tsx";
import {
    describePaymentMethod,
    formatAddress,
    formatTaxId,
    paymentMethodDetails,
} from "../frontend/src/components/pollen/payment-method-format.ts";
import { paymentMethods } from "../frontend/src/components/pollen/payment-trust-badge.tsx";
import {
    PollenBalance,
    SidebarBalance,
} from "../frontend/src/components/pollen/pollen-balance.tsx";
import { PollenPackButtons } from "../frontend/src/components/pollen/pollen-pack-controls.tsx";
import { WalletOverflow } from "../frontend/src/components/pollen/wallet-overflow.tsx";

vi.hoisted(() => {
    vi.stubGlobal("window", { location: { origin: "http://localhost:3000" } });
    vi.stubEnv("MODE", "development");
});
afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

it("shows active wallet limits and keeps Paid overflow off until enabled", () => {
    const html = renderToStaticMarkup(
        createElement(WalletOverflow, {
            limits: {
                questConcurrency: 4,
                totalConcurrency: 5,
                dailyQuestPollen: 10,
                paidRequestHold: 0.5,
            },
            enabled: false,
            questSpentToday: 3.25,
            paid: { balance: 5, held: 1.25, available: 3.75 },
        }),
    );
    expect(html).toContain("Simultaneous text requests using Quest Pollen: 4");
    expect(html).toContain("Local trial");
    expect(html).toContain("reserves at least 0.50 Pollen");
    expect(html).toContain("5 balance · 1.25 held · 3.75 available");
    expect(html).toContain("below zero");
    expect(html).toContain(
        "Simultaneous text requests across both balances: 5",
    );
    expect(html).toContain(
        "Quest Pollen spent today: 3.25 of 10. Resets at 00:00 UTC.",
    );
    expect(html).toContain("Use Paid Pollen when Quest limits are reached");
    expect(html).toContain('aria-checked="false"');
    const totalOnly = renderToStaticMarkup(
        createElement(WalletOverflow, {
            limits: {
                questConcurrency: 0,
                totalConcurrency: 5,
                dailyQuestPollen: 0,
                paidRequestHold: 0,
            },
            enabled: false,
            questSpentToday: 3.25,
            paid: { balance: 5, held: 1.25, available: 3.75 },
        }),
    );
    expect(totalOnly).not.toContain("Quest Pollen spent today");
    expect(totalOnly).not.toContain("reserves at least");
    expect(totalOnly).not.toContain('role="switch"');
});

function billing(
    overrides: {
        autoTopUp?: Partial<BillingOverview["autoTopUp"]>;
        paymentMethods?: BillingOverview["paymentMethods"];
        billingDetailsComplete?: boolean;
    } = {},
): BillingOverview {
    return {
        autoTopUp: {
            enabled: false,
            packAmountUsd: 20,
            lastIssue: null,
            ...overrides.autoTopUp,
        },
        lastPackPollen: null,
        paymentMethods: overrides.paymentMethods ?? [
            {
                id: "pm_card",
                type: "card",
                brand: "visa",
                last4: "4242",
                expMonth: 12,
                expYear: 2030,
                wallet: null,
                email: null,
                isDefault: true,
            },
        ],
        billingDetails: null,
        billingDetailsComplete: overrides.billingDetailsComplete ?? true,
        publishableKey: "pk_test_wallet",
    };
}

describe("automatic top-up on the tab label", () => {
    it("shows the active pack when on and Off when off, with no note", () => {
        expect(
            autoTopUpStatus(billing({ autoTopUp: { enabled: true } })),
        ).toEqual({
            tab: { on: true, label: "20", warning: false },
            text: null,
            action: null,
        });
        for (const state of [
            billing(),
            billing({ paymentMethods: [] }),
            // No card yet: the switch opens adding one first.
            billing({ paymentMethods: [], billingDetailsComplete: false }),
        ])
            expect(autoTopUpStatus(state)).toEqual({
                tab: { on: false, label: "Off", warning: false },
                text: null,
                action: null,
            });
    });

    it("flags the tab and says what to do when the bank asks or a card was declined", () => {
        const pending = autoTopUpStatus(
            billing({
                autoTopUp: {
                    enabled: true,
                    lastIssue: {
                        kind: "pending_payment",
                        invoiceUrl: "https://invoice.stripe.com/i/test",
                        occurredAt: "2026-09-29T22:30:00.000Z",
                    },
                },
            }),
        );
        expect(pending.tab).toEqual({
            on: true,
            label: "20",
            warning: true,
        });
        expect(pending.action).toEqual({
            kind: "link",
            label: "Approve",
            href: "https://invoice.stripe.com/i/test",
        });
        expect(pending.detail).toBeUndefined();

        // A card but no details: point to where they are on Stripe.
        const noDetails = autoTopUpStatus(
            billing({ billingDetailsComplete: false }),
        );
        expect(noDetails.action).toEqual({
            kind: "portal",
            label: "Add details",
        });
        expect(noDetails.detail).toMatch(/Profile settings/);

        // Turned off while the bank waits: no new purchases, but this one
        // is still payable, so Approve stays and says why.
        const pendingOff = autoTopUpStatus(
            billing({
                autoTopUp: {
                    enabled: false,
                    lastIssue: {
                        kind: "pending_payment",
                        invoiceUrl: "https://invoice.stripe.com/i/test",
                        occurredAt: "2026-09-29T22:30:00.000Z",
                    },
                },
            }),
        );
        expect(pendingOff.action).toEqual(pending.action);
        expect(pendingOff.detail).toMatch(/won’t buy again.*still needs/);

        const declinedIssue = {
            kind: "failed" as const,
            occurredAt: "2026-09-29T12:00:00.000Z",
        };
        expect(
            autoTopUpStatus(
                billing({
                    autoTopUp: { enabled: false, lastIssue: declinedIssue },
                }),
            ),
        ).toEqual({
            tab: { on: false, label: "Off", warning: true },
            // The attempt doesn't record which card; the default may be new.
            text: "Card declined",
            action: { kind: "portal", label: "Update card" },
        });

        // Turned back on after fixing the card: the old decline is history.
        expect(
            autoTopUpStatus(
                billing({
                    autoTopUp: { enabled: true, lastIssue: declinedIssue },
                }),
            ).tab.warning,
        ).toBe(false);
    });
});

describe("saved payment methods and billing details", () => {
    const base = {
        id: "pm_1",
        brand: null,
        last4: null,
        expMonth: null,
        expYear: null,
        wallet: null,
        email: null,
        isDefault: false,
    };

    it("names each method the way the buyer knows it", () => {
        const applePay = {
            ...base,
            type: "card",
            brand: "mastercard",
            last4: "4444",
            expMonth: 3,
            expYear: 2028,
            wallet: "apple_pay",
        };
        expect(describePaymentMethod(applePay)).toBe("Mastercard •••• 4444");
        expect(paymentMethodDetails(applePay)).toEqual([
            "exp 03/28",
            "Apple Pay",
        ]);
        const paypal = { ...base, type: "paypal", email: "anna@example.com" };
        expect(describePaymentMethod(paypal)).toBe("PayPal");
        expect(paymentMethodDetails(paypal)).toEqual(["anna@example.com"]);
        expect(
            describePaymentMethod({
                ...base,
                type: "sepa_debit",
                last4: "3000",
            }),
        ).toBe("SEPA Direct Debit •••• 3000");
        // A type Stripe adds later still shows up by name.
        expect(describePaymentMethod({ ...base, type: "crypto" })).toBe(
            "Crypto",
        );
    });

    it("prints the VAT check status and a one-line address", () => {
        expect(
            formatTaxId({
                type: "eu_vat",
                value: "EE102030405",
                verification: "verified",
            }),
        ).toBe("EE102030405 · verified");
        expect(
            formatTaxId({
                type: "eu_vat",
                value: "FR1",
                verification: "pending",
            }),
        ).toBe("FR1 · being checked");
        expect(
            formatAddress({
                name: null,
                company: null,
                taxIds: [],
                email: null,
                line1: "Tartu mnt 1",
                line2: null,
                city: "Tallinn",
                state: null,
                postalCode: "10115",
                country: "EE",
            }),
        ).toBe("Tartu mnt 1, 10115 Tallinn, Estonia");
    });
});

describe("payment logos before checkout", () => {
    it("puts the local method first and keeps general methods", () => {
        expect(paymentMethods("IN")[0]).toBe("upi");
        expect(paymentMethods("IN")).toContain("paypal");
        expect(paymentMethods("NL")).toEqual(
            expect.arrayContaining(["ideal-wero", "paypal"]),
        );
        expect(paymentMethods(null)).toContain("paypal");
    });

    it.each([undefined, null, "XX", "T1"])(
        "keeps the general list when the location is unknown (%s)",
        (country) =>
            expect(paymentMethods(country)).toEqual(paymentMethods(null)),
    );
});

describe("locked Quest pollen display", () => {
    it.each([true, false])(
        "shows spendable funds only when restricted=%s",
        (restricted) => {
            const router = createRouter({
                routeTree: createRootRoute(),
                history: createMemoryHistory(),
            });
            const html = renderToStaticMarkup(
                createElement(
                    RouterContextProvider,
                    { router },
                    createElement(PollenBalance, {
                        tierBalance: 35.54,
                        packBalance: 2,
                        tierWeek: 12.5,
                        questPollenRestricted: restricted,
                    }),
                ),
            );
            if (restricted) {
                expect(html).toContain("Available");
                expect(html).toContain("Quest balance locked");
                expect(html).not.toContain("37.54");
                expect(html).toContain("$2.00");
                expect(html).not.toContain("/ 7d");
            } else {
                expect(html).toContain("Total");
                expect(html).not.toContain("Quest balance locked");
                expect(html).toContain("$37.54");
                expect(html).toContain("+$12.50");
                expect(html).toContain("/ 7d");
            }
        },
    );

    it("keeps the balance visible with quiet purchase and support links", () => {
        const router = createRouter({
            routeTree: createRootRoute(),
            history: createMemoryHistory(),
        });
        const html = renderToStaticMarkup(
            createElement(
                RouterContextProvider,
                { router },
                createElement(PollenBalance, {
                    tierBalance: 35.54,
                    packBalance: 2,
                    questPollenRestricted: true,
                }),
            ),
        );
        expect(html).toContain("$35.54");
        expect(html).toContain("Verification needed");
        expect(html).toContain("make your first purchase");
        expect(html).toContain('href="/pollen#buy-pollen"');
        expect(html).toContain('href="mailto:hello@pollinations.ai"');
        expect(html).not.toContain('role="alert"');
        expect(html).not.toContain("request a review");

        const sidebar = renderToStaticMarkup(
            createElement(SidebarBalance, {
                kind: "tier",
                balance: 35.54,
                restricted: true,
            }),
        );
        expect(sidebar).toContain("$35.54");
        expect(sidebar).not.toContain("Frozen");
        expect(sidebar).toContain(
            'aria-label="Quest balance needs verification"',
        );
    });

    it("removes the restriction notice when the account is verified", () => {
        const html = renderToStaticMarkup(
            createElement(PollenBalance, {
                tierBalance: 35.54,
                packBalance: 2,
                questPollenRestricted: false,
                compact: true,
            }),
        );
        expect(html).toContain("35.54");
        expect(html).not.toContain("Verification needed");
        expect(html).not.toContain("couldn’t verify");
        const sidebar = renderToStaticMarkup(
            createElement(SidebarBalance, {
                kind: "tier",
                balance: 35.54,
                restricted: false,
            }),
        );
        expect(sidebar).not.toContain(
            'aria-label="Quest balance needs verification"',
        );
    });
});

describe("drawer wallet during an outage", () => {
    it("shows a warning on the Credits row instead of the amount", () => {
        const sidebar = renderToStaticMarkup(
            createElement(SidebarBalance, { kind: "paid" }),
        );
        expect(sidebar).toContain('aria-label="Unavailable during the outage"');
        expect(sidebar).not.toContain("$");
    });
});

describe("dollar amounts", () => {
    it.each([
        [0, "$0.00"],
        [2, "$2.00"],
        [12.5, "$12.50"],
        // Rounds down: a balance is never shown as more than it is.
        [1234.567, "$1,234.56"],
        [0.99999, "$0.9999"],
        // Requests cost fractions of a cent, so small balances keep them.
        [0.0042, "$0.0042"],
        [-1.2, "-$1.20"],
        [250_000, "$250K"],
    ])("formats %s Pollen as %s", (pollen, text) => {
        expect(formatUsd(pollen)).toBe(text);
    });

    it.each([0.00000003, -0.00000003])(
        "shows a wallet remainder of %s as zero on the card and sidebar",
        (balance) => {
            const card = renderToStaticMarkup(
                createElement(PollenBalance, {
                    tierBalance: balance,
                    packBalance: 1,
                    compact: true,
                }),
            );
            const sidebar = renderToStaticMarkup(
                createElement(SidebarBalance, { kind: "tier", balance }),
            );
            expect(card).toContain(">$0.00<");
            expect(sidebar).toContain(">$0.00<");
        },
    );

    it("labels a pack with the dollars it adds to the balance", () => {
        const [pack] = POLLEN_PACKS;
        const html = renderToStaticMarkup(
            createElement(PollenPackButtons, {
                packs: [pack],
                onSelect: () => {},
            }),
        );
        expect(html).toContain(`>$${pack.amountUsd}<`);
        expect(html).toContain(`aria-label="Select $${pack.amountUsd} for $`);
    });
});

import { POLLEN_PACKS } from "@shared/pollen-packs.ts";

describe("out-of-pollen banner", () => {
    const buy = "/pollen#buy-pollen";
    it.each([
        [
            "no credit in either balance",
            { tierBalance: 0, packBalance: 0 },
            [buy, "/quests"],
        ],
        // Locked Quest pollen cannot be spent, and quests would only add to it.
        [
            "only locked Quest pollen",
            { tierBalance: 35.54, packBalance: 0, questPollenRestricted: true },
            [buy, "mailto:hello@pollinations.ai"],
        ],
        // A tiny positive balance may still cover a small request.
        [
            "a remainder too small to show",
            { tierBalance: 0.00004, packBalance: 0 },
            [],
        ],
        ["Quest pollen left", { tierBalance: 0.5, packBalance: 0 }, []],
        ["Quest beside paid debt", { tierBalance: 0.5, packBalance: -1 }, []],
        ["paid beside Quest debt", { tierBalance: -1, packBalance: 0.5 }, []],
        [
            "paid pollen beside locked Quest pollen",
            { tierBalance: 35.54, packBalance: 2, questPollenRestricted: true },
            [],
        ],
    ])("links to the refills that help: %s", (_name, balance, links) => {
        const router = createRouter({
            routeTree: createRootRoute(),
            history: createMemoryHistory(),
        });
        const html = renderToStaticMarkup(
            createElement(
                RouterContextProvider,
                { router },
                createElement(OutOfPollenBanner, {
                    questPollenRestricted: false,
                    ...balance,
                }),
            ),
        );
        expect(
            [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]),
        ).toEqual(links);
        // A wallet with pollen renders nothing, not a banner without links.
        expect(html === "").toBe(links.length === 0);
    });
});

import {
    createMemoryHistory,
    createRootRoute,
    createRouter,
    RouterContextProvider,
} from "@tanstack/react-router";
