import { act, create } from "react-test-renderer";
import { beforeEach, expect, test, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
});

const account = {
    loggedIn: true,
    profile: { name: "Ada Lovelace" } as { name?: string; image?: string },
    pollenBudget: null as number | null,
    permissions: { account: ["usage"], models: ["openai/gpt-5"] as string[] },
};

vi.mock("@pollinations/sdk/react", () => ({
    isOutageError: () => false,
    useAuthState: () => ({ isLoggedIn: account.loggedIn }),
    useAuthActions: () => ({
        login: () => {},
        logout: () => {},
        enterUrl: new URL("https://enter.test"),
    }),
    useAccountProfile: () => ({ data: account.profile }),
    useAccountKey: () => ({
        data: {
            id: "key_1",
            pollenBudget: account.pollenBudget,
            permissions: account.permissions,
        },
        refresh: async () => {},
        error: null,
    }),
    useAccountBalance: () => ({
        data: { accountBalance: { paid: 2, tier: 1 } },
        refresh: async () => {},
        error: null,
    }),
}));

import { useAppUserAccount } from "./use-app-user-account.ts";
import { useUserProfile } from "./use-user-profile.ts";

beforeEach(() => {
    account.loggedIn = true;
    account.profile = { name: "Ada Lovelace" };
    account.pollenBudget = null;
    account.permissions = { account: ["usage"], models: ["openai/gpt-5"] };
});

function probe<T>(useHook: () => T): T {
    const api: { current: T | null } = { current: null };
    function Probe() {
        api.current = useHook();
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    if (api.current === null) throw new Error("hook did not run");
    return api.current;
}

test("names the user and derives avatar initials", () => {
    expect(probe(useUserProfile)).toMatchObject({
        isLoggedIn: true,
        displayName: "Ada Lovelace",
        initials: "AL",
    });
});

test("falls back to the GitHub username when no name is set", () => {
    account.profile = {
        githubUsername: "ada",
    } as unknown as typeof account.profile;
    expect(probe(useUserProfile).displayName).toBe("ada");
});

test("builds the dashboard, top-up and key links for an unlimited key", () => {
    const user = probe(useAppUserAccount);

    expect(user).toMatchObject({
        isLoggedIn: true,
        name: "Ada Lovelace",
        dashboardUrl: "https://enter.test/pollen",
        topUpUrl: "https://enter.test/top-up",
        editKeyUrl: "https://enter.test/edit-key?id=key_1",
        pollenSource: {
            type: "wallet",
            balances: { paid: 2, quest: 1 },
        },
    });
});

test("shows a key budget instead of the wallet when the key is limited", () => {
    account.pollenBudget = 5;
    const user = probe(useAppUserAccount);

    expect(user.pollenSource).toEqual({
        type: "budget",
        remaining: 5,
        generationEnabled: true,
    });
    expect(user.editKeyUrl).toBe("https://enter.test/edit-key?id=key_1");
});
