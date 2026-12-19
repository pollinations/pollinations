import { useAccountProfile, useAuthState } from "@pollinations/sdk/react";

export type UseUserProfileOptions = {
    /**
     * Fetch the profile in addition to being logged in. Defaults to `true`;
     * the profile is never fetched while logged out.
     */
    enabled?: boolean;
};

export type UseUserProfileResult = {
    isLoggedIn: boolean;
    /** `profile.name` as returned, `null` when absent or logged out. */
    name: string | null;
    /**
     * Name to show: `profile.name`, falling back to the GitHub username when
     * the `profile` scope was not granted (or `name` is empty). `null` when
     * logged out, or when neither is available.
     */
    displayName: string | null;
    avatarUrl: string | null;
    /**
     * Initials from `profile.name` only (never the GitHub username), for use
     * when there is no avatar image. `null` when no initials can be formed.
     */
    initials: string | null;
};

/**
 * Initials for a display name: the first two letters of a single word, or
 * the first letters of the first and last words. `null` for a blank name.
 */
export function getUserInitials(name: string): string | null {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase() || null;
    const first = parts[0][0] ?? "";
    const last = parts[parts.length - 1][0] ?? "";
    return (first + last).toUpperCase() || null;
}

/**
 * The logged-in user's profile as `UserName` and `UserAvatar` present it:
 * display name with its GitHub fallback, avatar URL, and initials.
 */
export function useUserProfile(
    options: UseUserProfileOptions = {},
): UseUserProfileResult {
    const { enabled = true } = options;
    const { isLoggedIn } = useAuthState();
    const { data: profile } = useAccountProfile({
        enabled: isLoggedIn && enabled,
    });
    // Mask any stale profile once logged out, as the components did.
    if (!isLoggedIn) {
        return {
            isLoggedIn,
            name: null,
            displayName: null,
            avatarUrl: null,
            initials: null,
        };
    }
    return {
        isLoggedIn,
        name: profile?.name ?? null,
        displayName: profile?.name || profile?.githubUsername || null,
        avatarUrl: profile?.image ?? null,
        initials: profile?.name ? getUserInitials(profile.name) : null,
    };
}
