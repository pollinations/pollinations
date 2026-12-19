import { PollinationsError } from "@pollinations/sdk";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    type UseAppUserAccountOptions,
    type UseAppUserAccountResult,
    useAppUserAccount,
} from "./use-app-user-account.ts";

const sdk = vi.hoisted(() => ({
    auth: { isLoggedIn: true },
    profile: {
        data: null as {
            name?: string | null;
            githubUsername?: string | null;
            image?: string | null;
        } | null,
    },
    key: {
        data: undefined as
            | {
                  id?: string;
                  pollenBudget?: number | null;
                  permissions?: {
                      account?: string[] | null;
                      models?: string[] | null;
                  };
              }
            | undefined,
        error: null as Error | null,
        refresh: vi.fn(async () => {}),
    },
    balance: {
        data: undefined as
            | { accountBalance?: { paid: number; tier: number } }
            | undefined,
        error: null as Error | null,
        refresh: vi.fn(async () => {}),
    },
    actions: {
        login: vi.fn(),
        logout: vi.fn(),
        enterUrl: "https://enter.pollinations.ai",
    },
    enabled: {
        profile: [] as boolean[],
        key: [] as boolean[],
        balance: [] as boolean[],
    },
}));

vi.mock("@pollinations/sdk/react", async (importActual) => ({
    isOutageError: (
        await importActual<typeof import("@pollinations/sdk/react")>()
    ).isOutageError,
    useAuthState: () => sdk.auth,
    useAccountProfile: (options: { enabled?: boolean }) => {
        sdk.enabled.profile.push(options.enabled ?? true);
        return sdk.profile;
    },
    useAccountKey: (options: { enabled?: boolean }) => {
        sdk.enabled.key.push(options.enabled ?? true);
        return sdk.key;
    },
    useAccountBalance: (options: { enabled?: boolean }) => {
        sdk.enabled.balance.push(options.enabled ?? true);
        return sdk.balance;
    },
    useAuthActions: () => sdk.actions,
}));

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    sdk.auth.isLoggedIn = true;
    sdk.profile.data = {
        name: "Pollinations Agent",
        githubUsername: "agent-dev",
        image: null,
    };
    sdk.key.data = {
        id: "key-1",
        pollenBudget: 5,
        permissions: { account: [], models: ["openai"] },
    };
    sdk.key.error = null;
    sdk.balance.data = undefined;
    sdk.balance.error = null;
    sdk.enabled = { profile: [], key: [], balance: [] };
    sdk.key.refresh.mockClear();
    sdk.balance.refresh.mockClear();
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function renderAccount(options: UseAppUserAccountOptions = {}) {
    await act(async () => renderer?.unmount());
    let result: UseAppUserAccountResult | undefined;
    function Probe(props: UseAppUserAccountOptions) {
        result = useAppUserAccount(props);
        return null;
    }
    await act(async () => {
        renderer = create(createElement(Probe, options));
    });
    if (!result) throw new Error("hook did not render");
    return result;
}

describe("useAppUserAccount", () => {
    test("shows the connected key budget and account links", async () => {
        const result = await renderAccount({
            returnUrl: "https://app.example/?room=abc#thread",
        });

        expect(result.isLoggedIn).toBe(true);
        expect(result.displayName).toBe("Pollinations Agent");
        expect(result.avatarUrl).toBeNull();
        expect(result.canReadWallet).toBe(false);
        expect(result.pollenSource).toEqual({
            type: "budget",
            remaining: 5,
            generationEnabled: true,
        });
        expect(result.dashboardHref).toBe(
            "https://enter.pollinations.ai/pollen",
        );
        expect(result.topUpHref).toBe(
            "https://enter.pollinations.ai/top-up?redirect=https%3A%2F%2Fapp.example%2F%3Froom%3Dabc%23thread",
        );
        expect(result.permissionsHref).toBe(
            "https://enter.pollinations.ai/edit-key?id=key-1&redirect=https%3A%2F%2Fapp.example%2F%3Froom%3Dabc%23thread",
        );
        expect(result.login).toBe(sdk.actions.login);
        expect(result.logout).toBe(sdk.actions.logout);
        expect(sdk.enabled.profile).toEqual([true]);
        expect(sdk.enabled.key).toEqual([true]);
        // A budgeted key never reads the owner's wallet.
        expect(sdk.enabled.balance).toEqual([false]);
    });

    test("marks generation disabled when the key allows no models", async () => {
        sdk.key.data = {
            ...sdk.key.data,
            permissions: { account: [], models: [] },
        };

        const result = await renderAccount();

        expect(result.pollenSource).toEqual({
            type: "budget",
            remaining: 5,
            generationEnabled: false,
        });
    });

    test("reads the wallet for an unlimited key with usage permission", async () => {
        sdk.key.data = {
            ...sdk.key.data,
            pollenBudget: null,
            permissions: { account: ["usage"], models: ["openai"] },
        };
        sdk.balance.data = { accountBalance: { paid: 3, tier: 7 } };

        const result = await renderAccount();

        expect(result.canReadWallet).toBe(true);
        expect(sdk.enabled.balance).toEqual([true]);
        expect(result.pollenSource).toEqual({
            type: "wallet",
            balances: { paid: 3, quest: 7 },
        });
    });

    test("shows unlimited when the key cannot read the wallet", async () => {
        sdk.key.data = {
            ...sdk.key.data,
            pollenBudget: null,
            permissions: { account: [], models: ["openai"] },
        };

        const result = await renderAccount();

        expect(result.canReadWallet).toBe(false);
        expect(sdk.enabled.balance).toEqual([false]);
        expect(result.pollenSource).toEqual({
            type: "budget",
            remaining: null,
        });
    });

    test("shows unavailable on outage, ahead of any budget", async () => {
        sdk.key.error = new PollinationsError("Down", "UNKNOWN_ERROR", 503);
        await expect(renderAccount()).resolves.toMatchObject({
            pollenSource: { type: "unavailable" },
        });

        sdk.key.error = null;
        sdk.key.data = {
            ...sdk.key.data,
            pollenBudget: null,
            permissions: { account: ["usage"], models: ["openai"] },
        };
        sdk.balance.data = { accountBalance: { paid: 3, tier: 7 } };
        sdk.balance.error = new PollinationsError(
            "Offline",
            "NETWORK_ERROR",
            0,
        );
        await expect(renderAccount()).resolves.toMatchObject({
            pollenSource: { type: "unavailable" },
        });

        sdk.balance.error = new PollinationsError("No", "FORBIDDEN", 403);
        await expect(renderAccount()).resolves.toMatchObject({
            pollenSource: {
                type: "wallet",
                balances: { paid: 3, quest: 7 },
            },
        });
    });

    test("falls back for display name and hides permissions without a key id", async () => {
        sdk.profile.data = { name: "", githubUsername: "agent-dev" };
        sdk.key.data = { ...sdk.key.data, id: undefined };

        const result = await renderAccount({
            dashboardHref: "https://app.example/dashboard",
        });

        expect(result.displayName).toBe("agent-dev");
        expect(result.permissionsHref).toBeUndefined();
        expect(result.dashboardHref).toBe("https://app.example/dashboard");

        sdk.profile.data = null;
        await expect(renderAccount()).resolves.toMatchObject({
            displayName: "Connected user",
            avatarUrl: undefined,
        });
    });

    test("defaults the return link to the current page, none on the server", async () => {
        vi.stubGlobal("window", {
            location: { href: "https://app.example/?room=abc#thread" },
        });
        const browser = await renderAccount();
        expect(browser.topUpHref).toContain(
            "redirect=https%3A%2F%2Fapp.example%2F%3Froom%3Dabc%23thread",
        );

        vi.unstubAllGlobals();
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        const server = await renderAccount();
        expect(server.topUpHref).toBe("https://enter.pollinations.ai/top-up");
        expect(server.permissionsHref).toBe(
            "https://enter.pollinations.ai/edit-key?id=key-1",
        );
    });

    test("does not fetch account data while logged out", async () => {
        sdk.auth.isLoggedIn = false;

        const result = await renderAccount();

        expect(result.isLoggedIn).toBe(false);
        expect(sdk.enabled.profile).toEqual([false]);
        expect(sdk.enabled.key).toEqual([false]);
        expect(sdk.enabled.balance).toEqual([false]);
    });

    test("refresh refreshes the key and balance", async () => {
        const result = await renderAccount();

        await act(async () => result.refresh());

        expect(sdk.key.refresh).toHaveBeenCalledOnce();
        expect(sdk.balance.refresh).toHaveBeenCalledOnce();
    });

    test("refreshes when the tab becomes visible again", async () => {
        const listeners = new Map<string, () => void>();
        const documentStub = {
            visibilityState: "hidden",
            addEventListener: vi.fn((type: string, handler: () => void) =>
                listeners.set(type, handler),
            ),
            removeEventListener: vi.fn((type: string) =>
                listeners.delete(type),
            ),
        };
        vi.stubGlobal("document", documentStub);

        await renderAccount();
        const onVisible = listeners.get("visibilitychange");
        expect(onVisible).toBeTypeOf("function");

        onVisible?.();
        expect(sdk.key.refresh).not.toHaveBeenCalled();
        expect(sdk.balance.refresh).not.toHaveBeenCalled();

        documentStub.visibilityState = "visible";
        onVisible?.();
        expect(sdk.key.refresh).toHaveBeenCalledOnce();
        expect(sdk.balance.refresh).toHaveBeenCalledOnce();

        await act(async () => renderer?.unmount());
        renderer = undefined;
        expect(documentStub.removeEventListener).toHaveBeenCalledWith(
            "visibilitychange",
            onVisible,
        );
    });

    test("skips the visibility refresh when logged out or disabled", async () => {
        const addEventListener = vi.fn();
        vi.stubGlobal("document", {
            visibilityState: "visible",
            addEventListener,
            removeEventListener: vi.fn(),
        });

        sdk.auth.isLoggedIn = false;
        await renderAccount();
        expect(addEventListener).not.toHaveBeenCalled();

        sdk.auth.isLoggedIn = true;
        await renderAccount({ refreshOnVisible: false });
        expect(addEventListener).not.toHaveBeenCalled();
    });
});
