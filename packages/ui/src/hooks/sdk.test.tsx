import type { Pollinations } from "@pollinations/sdk";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    useAppUserAccount,
    useReferenceUploads,
    useUserProfile,
} from "./sdk.ts";

const account = vi.hoisted(() => ({
    isLoggedIn: true,
    profile: {} as Record<string, unknown>,
    key: {} as Record<string, unknown>,
    wallet: undefined as { paid: number; tier: number } | undefined,
}));

vi.mock("@pollinations/sdk/react", () => ({
    isOutageError: () => false,
    usePollinationsChatTransport: () => ({}),
    useAuthState: () => ({ isLoggedIn: account.isLoggedIn }),
    useAuthActions: () => ({
        login: () => {},
        logout: () => {},
        enterUrl: "https://enter.example",
    }),
    useAccountProfile: () => ({ data: account.profile }),
    useAccountKey: () => ({ data: account.key, refresh: async () => {} }),
    useAccountBalance: () => ({
        data: account.wallet && { accountBalance: account.wallet },
        refresh: async () => {},
    }),
}));

let renderer: ReactTestRenderer | undefined;

async function renderHook<T>(use: () => T) {
    const result = {} as { current: T };
    function Probe() {
        result.current = use();
        return null;
    }
    await act(async () => {
        renderer = create(<Probe />);
    });
    return result;
}

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", {
        addEventListener: () => {},
        removeEventListener: () => {},
    });
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    account.isLoggedIn = true;
    account.profile = {};
    account.key = {};
    account.wallet = undefined;
    vi.unstubAllGlobals();
});

it("useUserProfile falls back to the GitHub name and builds initials", async () => {
    account.profile = { githubUsername: "octocat" };
    const fallback = await renderHook(() => useUserProfile());
    expect(fallback.current.displayName).toBe("octocat");
    expect(fallback.current.initials).toBe(null);

    account.profile = { name: "Ada King Lovelace" };
    const named = await renderHook(() => useUserProfile());
    expect(named.current.initials).toBe("AL");
});

it("useUserProfile hides a cached profile after sign-out", async () => {
    account.isLoggedIn = false;
    account.profile = { name: "Ada" };
    const signedOut = await renderHook(() => useUserProfile());
    expect(signedOut.current.displayName).toBe(null);
});

it("useAppUserAccount shows an app key's budget and links back", async () => {
    account.key = { id: "key_1", pollenBudget: 2 };
    const budget = await renderHook(() => useAppUserAccount());
    expect(budget.current.pollen).toEqual({
        type: "budget",
        remaining: 2,
        generationEnabled: true,
    });
    expect(budget.current.editKeyUrl).toBe(
        "https://enter.example/edit-key?id=key_1",
    );
    expect(budget.current.topUpUrl).toBe("https://enter.example/top-up");
});

it("useAppUserAccount shows the wallet only when the key may read it", async () => {
    account.wallet = { paid: 1, tier: 3 };
    account.key = {
        pollenBudget: null,
        permissions: { account: ["usage"] },
    };
    const readable = await renderHook(() => useAppUserAccount());
    expect(readable.current.pollen).toEqual({
        type: "wallet",
        balances: { paid: 1, quest: 3 },
    });

    account.wallet = undefined;
    account.key = { pollenBudget: null };
    const closed = await renderHook(() => useAppUserAccount());
    expect(closed.current.pollen).toEqual({
        type: "budget",
        remaining: null,
    });
});

it("useReferenceUploads uploads a file once and retries a failure", async () => {
    const upload = vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue({ url: "https://media.example/a" });
    const client = { upload } as unknown as Pollinations;
    const uploads = await renderHook(() => useReferenceUploads(client));
    const clip = new File(["a"], "a.wav");

    await expect(uploads.current.upload(clip)).rejects.toThrow("offline");
    await expect(uploads.current.upload(clip)).resolves.toBe(
        "https://media.example/a",
    );
    await uploads.current.upload(clip);
    expect(upload).toHaveBeenCalledTimes(2);
});

it("useReferenceUploads rejects while signed out", async () => {
    const uploads = await renderHook(() => useReferenceUploads(null));
    await expect(uploads.current.upload(new File([], "a"))).rejects.toThrow(
        "Connect",
    );
});
