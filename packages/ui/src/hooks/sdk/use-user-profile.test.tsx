import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    type UseUserProfileValue,
    useUserProfile,
} from "./use-user-profile.ts";

const sdk = vi.hoisted(() => ({
    auth: { isLoggedIn: true },
    profile: {
        data: {
            name: "Pollinations Agent",
            githubUsername: "pollinations-agent",
            image: "https://example.test/avatar.png",
        } as {
            name: string;
            githubUsername: string;
            image: string | null;
        } | null,
    },
}));

vi.mock("@pollinations/sdk/react", () => ({
    useAuthState: () => sdk.auth,
    useAccountProfile: () => sdk.profile,
}));

function probe(): UseUserProfileValue {
    let value: UseUserProfileValue | undefined;
    function Probe() {
        value = useUserProfile();
        return null;
    }
    renderToStaticMarkup(<Probe />);
    if (!value) throw new Error("hook did not run");
    return value;
}

afterEach(() => {
    sdk.auth.isLoggedIn = true;
    sdk.profile.data = {
        name: "Pollinations Agent",
        githubUsername: "pollinations-agent",
        image: "https://example.test/avatar.png",
    };
});

describe("useUserProfile", () => {
    it("exposes the display name, avatar and initials", () => {
        const value = probe();
        expect(value.isLoggedIn).toBe(true);
        expect(value.displayName).toBe("Pollinations Agent");
        expect(value.avatarUrl).toBe("https://example.test/avatar.png");
        expect(value.initials).toBe("PA");
    });

    it("falls back to the GitHub username and one-word initials", () => {
        sdk.profile.data = {
            name: "",
            githubUsername: "agent",
            image: null,
        };
        const value = probe();
        expect(value.displayName).toBe("agent");
        expect(value.avatarUrl).toBeUndefined();
        expect(value.initials).toBeNull();

        sdk.profile.data = {
            name: "agent",
            githubUsername: "agent",
            image: null,
        };
        expect(probe().initials).toBe("AG");
    });

    it("collapses to nulls when logged out", () => {
        sdk.auth.isLoggedIn = false;
        const value = probe();
        expect(value.profile).toBeNull();
        expect(value.displayName).toBeNull();
        expect(value.avatarUrl).toBeUndefined();
    });
});
