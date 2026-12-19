import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    getUserInitials,
    type UseUserProfileOptions,
    type UseUserProfileResult,
    useUserProfile,
} from "./use-user-profile.ts";

const sdk = vi.hoisted(() => ({
    auth: { isLoggedIn: true },
    profile: {
        data: null as {
            name?: string | null;
            githubUsername: string | null;
            image: string | null;
        } | null,
    },
    profileOptions: [] as { enabled?: boolean }[],
}));

vi.mock("@pollinations/sdk/react", () => ({
    useAuthState: () => sdk.auth,
    useAccountProfile: (options: { enabled?: boolean }) => {
        sdk.profileOptions.push(options);
        return sdk.profile;
    },
}));

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    sdk.auth.isLoggedIn = true;
    sdk.profile.data = {
        name: "Ada Lovelace",
        githubUsername: "ada-dev",
        image: "https://example.com/ada.png",
    };
    sdk.profileOptions = [];
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
});

async function renderProfile(options: UseUserProfileOptions = {}) {
    await act(async () => renderer?.unmount());
    let result: UseUserProfileResult | undefined;
    function Probe(props: UseUserProfileOptions) {
        result = useUserProfile(props);
        return null;
    }
    await act(async () => {
        renderer = create(createElement(Probe, options));
    });
    if (!result) throw new Error("hook did not render");
    return result;
}

describe("useUserProfile", () => {
    test("returns display name, avatar, and initials", async () => {
        await expect(renderProfile()).resolves.toEqual({
            isLoggedIn: true,
            name: "Ada Lovelace",
            displayName: "Ada Lovelace",
            avatarUrl: "https://example.com/ada.png",
            initials: "AL",
        });
        expect(sdk.profileOptions).toEqual([{ enabled: true }]);
    });

    test("falls back to the GitHub username, never for initials", async () => {
        sdk.profile.data = {
            name: "",
            githubUsername: "ada-dev",
            image: null,
        };

        const result = await renderProfile();

        expect(result.name).toBe("");
        expect(result.displayName).toBe("ada-dev");
        expect(result.avatarUrl).toBeNull();
        expect(result.initials).toBeNull();
    });

    test("returns nulls when neither name nor username is available", async () => {
        sdk.profile.data = { name: null, githubUsername: null, image: null };

        const result = await renderProfile();

        expect(result.displayName).toBeNull();
        expect(result.initials).toBeNull();
    });

    test("masks a stale profile and skips fetching while logged out", async () => {
        sdk.auth.isLoggedIn = false;

        await expect(renderProfile()).resolves.toEqual({
            isLoggedIn: false,
            name: null,
            displayName: null,
            avatarUrl: null,
            initials: null,
        });
        expect(sdk.profileOptions).toEqual([{ enabled: false }]);
    });

    test("honours enabled false while logged in", async () => {
        await renderProfile({ enabled: false });

        expect(sdk.profileOptions).toEqual([{ enabled: false }]);
    });
});

describe("getUserInitials", () => {
    test.each([
        ["Ada Lovelace", "AL"],
        ["Ada Byron Lovelace", "AL"],
        ["ada", "AD"],
        ["a", "A"],
        ["  Ada   Lovelace  ", "AL"],
        ["", null],
        ["   ", null],
    ])("initials for %j are %j", (name, expected) => {
        expect(getUserInitials(name)).toBe(expected);
    });
});
