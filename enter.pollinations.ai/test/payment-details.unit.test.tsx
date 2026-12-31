import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { BillingOverview } from "../frontend/src/backend-types.ts";
import { BillingPanel } from "../frontend/src/components/pollen/payment-details.tsx";

vi.hoisted(() => {
    vi.stubGlobal("window", { location: { origin: "http://localhost:3000" } });
    vi.stubEnv("MODE", "development");
});

afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

const FULL_DETAILS: NonNullable<BillingOverview["billingDetails"]> = {
    name: "Ada Lovelace",
    company: "Analytical Engines Ltd",
    taxIds: [
        { type: "eu_vat", value: "EE102030405", verification: "verified" },
    ],
    email: "ada@example.com",
    line1: "Tartu mnt 1",
    line2: null,
    city: "Tallinn",
    state: null,
    postalCode: "10115",
    country: "EE",
};

const CARD_METHOD: BillingOverview["paymentMethods"][number] = {
    id: "pm_card",
    type: "card",
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2030,
    wallet: null,
    email: null,
    isDefault: true,
};

const PAYPAL_METHOD: BillingOverview["paymentMethods"][number] = {
    id: "pm_paypal",
    type: "paypal",
    brand: null,
    last4: null,
    expMonth: null,
    expYear: null,
    wallet: null,
    email: "buyer@paypal.test",
    isDefault: false,
};

const LINK_METHOD: BillingOverview["paymentMethods"][number] = {
    id: "pm_link",
    type: "link",
    brand: null,
    last4: null,
    expMonth: null,
    expYear: null,
    wallet: null,
    email: "buyer@link.test",
    isDefault: false,
};

function makeBilling(
    overrides: Partial<BillingOverview> = {},
): BillingOverview {
    return {
        autoTopUp: {
            enabled: false,
            packAmountUsd: 20,
            lastIssue: null,
        },
        lastPackPollen: null,
        paymentMethods: [],
        billingDetails: null,
        billingDetailsComplete: true,
        publishableKey: "pk_test_billing",
        ...overrides,
    };
}

let renderer: ReactTestRenderer | undefined;

async function renderPanel(billing: BillingOverview) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => {
        renderer = create(<BillingPanel billing={billing} />);
    });
    return renderer as ReactTestRenderer;
}

function getText(tree: ReactTestRenderer): string {
    const parts: string[] = [];
    const visit = (node: unknown) => {
        if (typeof node === "string") {
            parts.push(node);
            return;
        }
        if (Array.isArray(node)) {
            for (const child of node) visit(child);
            return;
        }
        if (node && typeof node === "object" && "children" in node) {
            visit((node as { children: unknown }).children);
        }
    };
    visit(tree.toJSON());
    return parts.join(" ");
}

function findRevealButtons(tree: ReactTestRenderer) {
    return tree.root.findAllByType("button").filter((button) => {
        const label = button.props["aria-label"];
        return typeof label === "string" && /^(Show|Hide) /.test(label);
    });
}

afterEach(async () => {
    if (renderer) {
        await act(async () => {
            renderer?.unmount();
        });
        renderer = undefined;
    }
});

describe("BillingPanel privacy toggles", () => {
    it("hides billing details by default, keeps Incomplete visible, and toggles open/closed", async () => {
        const tree = await renderPanel(
            makeBilling({
                paymentMethods: [CARD_METHOD],
                billingDetails: FULL_DETAILS,
                billingDetailsComplete: false,
            }),
        );

        const initial = getText(tree);
        expect(initial).toContain("Billing details hidden");
        expect(initial).toContain("Incomplete");
        for (const secret of [
            "Ada Lovelace",
            "Analytical Engines Ltd",
            "EE102030405",
            "Tartu mnt 1",
            "ada@example.com",
        ]) {
            expect(initial).not.toContain(secret);
        }

        const buttons = findRevealButtons(tree);
        expect(buttons).toHaveLength(1);
        expect(buttons[0].props["aria-label"]).toBe("Show billing details");
        expect(buttons[0].props["aria-pressed"]).toBe(false);

        await act(async () => {
            buttons[0].props.onClick();
        });

        const revealed = getText(tree);
        expect(revealed).toContain("Ada Lovelace");
        expect(revealed).toContain("Analytical Engines Ltd");
        expect(revealed).toContain("EE102030405 · verified");
        expect(revealed).toContain("Tartu mnt 1, 10115 Tallinn, Estonia");
        expect(revealed).toContain("ada@example.com");
        expect(revealed).toContain("Incomplete");
        expect(buttons[0].props["aria-label"]).toBe("Hide billing details");
        expect(buttons[0].props["aria-pressed"]).toBe(true);

        await act(async () => {
            buttons[0].props.onClick();
        });
        expect(getText(tree)).not.toContain("ada@example.com");
    });

    it("omits toggles when there are no billing details or payment emails", async () => {
        const tree = await renderPanel(
            makeBilling({
                paymentMethods: [CARD_METHOD],
                billingDetails: null,
            }),
        );

        const text = getText(tree);
        expect(text).toContain("Visa •••• 4242");
        expect(text).toContain("exp 12/30");
        expect(text).toContain("Added at your first purchase");
        expect(findRevealButtons(tree)).toHaveLength(0);
    });

    it("hides PayPal and Link emails by default while leaving card rows visible", async () => {
        const tree = await renderPanel(
            makeBilling({
                paymentMethods: [CARD_METHOD, PAYPAL_METHOD, LINK_METHOD],
                billingDetails: null,
            }),
        );

        const initial = getText(tree);
        expect(initial).toContain("Visa •••• 4242");
        expect(initial).toContain("exp 12/30");
        expect(initial).toContain("PayPal");
        expect(initial).toContain("Link");
        expect(initial).toContain("email hidden");
        expect(initial).not.toContain("buyer@paypal.test");
        expect(initial).not.toContain("buyer@link.test");

        const buttons = findRevealButtons(tree);
        expect(buttons).toHaveLength(1);
        expect(buttons[0].props["aria-label"]).toBe("Show payment emails");
        expect(buttons[0].props["aria-pressed"]).toBe(false);

        await act(async () => {
            buttons[0].props.onClick();
        });

        const revealed = getText(tree);
        expect(revealed).toContain("buyer@paypal.test");
        expect(revealed).toContain("buyer@link.test");
        expect(revealed).not.toContain("email hidden");
        expect(buttons[0].props["aria-label"]).toBe("Hide payment emails");
        expect(buttons[0].props["aria-pressed"]).toBe(true);
    });
});
