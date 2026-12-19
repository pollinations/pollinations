import { useAccountProfile, useAuthState } from "@pollinations/sdk/react";

export type UserProfile = {
    isLoggedIn: boolean;
    profile: ReturnType<typeof useAccountProfile>["data"];
    /** Display name, else GitHub username, else null. */
    displayName: string | null;
    /** Two-letter initials for an avatar fallback. */
    initials: string | null;
};

function initials(name: string): string | null {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase() || null;
    const first = parts[0][0] ?? "";
    const last = parts[parts.length - 1][0] ?? "";
    return (first + last).toUpperCase() || null;
}

/**
 * The signed-in account's profile with the two labels an avatar and a name
 * need. Everything is null while logged out or before the profile loads.
 */
export function useUserProfile(): UserProfile {
    const { isLoggedIn } = useAuthState();
    // The profile is readable only for a signed-in account, so ask only then.
    const { data: profile } = useAccountProfile({ enabled: isLoggedIn });
    const displayName = profile?.name || profile?.githubUsername || null;
    return {
        isLoggedIn,
        profile,
        displayName,
        initials: displayName ? initials(displayName) : null,
    };
}
