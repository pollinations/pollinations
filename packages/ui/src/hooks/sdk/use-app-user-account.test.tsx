import { PollinationsError } from "@pollinations/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    type UseAppUserAccountValue,
    useAppUserAccount,
} from "./use-app-user-account.ts";

const sdk = vi.hoisted(() => ({
    auth: { isLoggedIn: true },
    profile: {
        data: {
            name: "Pollinations Agent",
            githubUsername: "agent",
            image: null as string | null,
        },
    },
    key: {
        data: {
            id: "key-1" as string | undefined,
            pollenBudget: 5 as number | null,
            permissions: { account: [] as string[], models: ["openai"] },
        },
        error: null as Error | null,
        refresh: vi.fn(),
    },
    balance: {
        data: undefined as
            | { accountBalance: { paid: number; tier: number } }
            | undefined,
        error: null as Error | null,
        refresh: vi.fn(),
    },
    actions: {
        login: vi.fn(),
        logout: vi.fn(),
        enterUrl: "https://enter.pollinations.ai",
    },
}));

vi.mock("@pollinations/sdk/react", async (importActual) => ({
    isOutageError: (
        await importActual<typeof import("@pollinations/sdk/react")>()
    ).isOutageError,
    useAuthState: () => sdk.auth,
    useAccountProfile: () => sdk.profile,
    useAccountKey: () => sdk.key,
    useAccountBalance: () => sdk.balance,
    useAuthActions: () => sdk.actions,
}));

function probe(): UseAppUserAccountValue {
    let value: UseAppUserAccountValue | undefined;
    function Probe() {
        value = useAppUserAccount();
        return null;
    }
    renderToStaticMarkup(<Probe />);
    if (!value) throw new Error("hook did not run");
    return value;
}

afterEach(() => {
    vi.unstubAllGlobals();
    sdk.auth.isLoggedIn = true;
    sdk.key.data = {
        id: "key-1",
        pollenBudget: 5,
        permissions: { account: [], models: ["openai"] },
    };
    sdk.key.error = null;
    sdk.balance.data = undefined;
    sdk.balance.error = null;
});

describe("useAppUserAccount", () => {
    it("derives the budget source and key links for a limited key", () => {
        const value = probe();
        expect(value.isLoggedIn).toBe(true);
        expect(value.displayName).toBe("Pollinations Agent");
        expect(value.pollenSource).toEqual({
            type: "budget",
            remaining: 5,
            generationEnabled: true,
        });
        expect(value.editKeyUrl).toContain("/edit-key");
        expect(value.editKeyUrl).toContain("id=key-1");
        expect(value.topUpUrl).toContain("/top-up");
        expect(value.dashboardHref).toBe(
            "https://enter.pollinations.ai/pollen",
        );
    });

    it("drops the permissions link without a key id", () => {
        sdk.key.data = { ...sdk.key.data, id: undefined };
        expect(probe().editKeyUrl).toBeUndefined();
    });

    it("reads the wallet for an unlimited key with usage permission", () => {
        sdk.key.data = {
            ...sdk.key.data,
            pollenBudget: null,
            permissions: { account: ["usage"], models: ["openai"] },
        };
        sdk.balance.data = { accountBalance: { paid: 3, tier: 7 } };
        expect(probe().pollenSource).toEqual({
            type: "wallet",
            balances: { paid: 3, quest: 7 },
        });
    });

    it("marks the balance unavailable only during an outage", () => {
        sdk.key.data = undefined as never;
        sdk.key.error = new PollinationsError("Down", "UNKNOWN_ERROR", 503);
        expect(probe().pollenSource).toEqual({ type: "unavailable" });

        sdk.key.error = new PollinationsError("No", "FORBIDDEN", 403);
        expect(probe().pollenSource).toBeUndefined();
    });

    it("keeps the return URL in outbound links", () => {
        vi.stubGlobal("window", {
            location: { href: "https://app.example/?room=abc#thread" },
        });
        const value = probe();
        expect(value.topUpUrl).toContain(
            "redirect=https%3A%2F%2Fapp.example%2F%3Froom%3Dabc%23thread",
        );
        expect(value.editKeyUrl).toContain(
            "redirect=https%3A%2F%2Fapp.example%2F%3Froom%3Dabc%23thread",
        );
    });

    it("falls back when logged out", () => {
        sdk.auth.isLoggedIn = false;
        const value = probe();
        expect(value.isLoggedIn).toBe(false);
        // The menu is not rendered logged out, so the derived source is
        // irrelevant; the hook just reports auth state and actions.
        expect(value.displayName).toBe("Connected user");
    });
});
