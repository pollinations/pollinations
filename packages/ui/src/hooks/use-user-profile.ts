import { useAccountProfile, useAuthState } from "@pollinations/sdk/react";

function initialsOf(name: string): string | null {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase() || null;
    const first = parts[0][0] ?? "";
    const last = parts[parts.length - 1][0] ?? "";
    return (first + last).toUpperCase() || null;
}

/** The signed-in visitor's profile, with the name and initials to show. */
export function useUserProfile() {
    const { isLoggedIn } = useAuthState();
    const { data } = useAccountProfile({ enabled: isLoggedIn });
    const profile = isLoggedIn ? data : null;
    return {
        isLoggedIn,
        profile,
        /** GitHub username when `name` is empty or was not granted. */
        displayName: profile?.name || profile?.githubUsername || null,
        initials: profile?.name ? initialsOf(profile.name) : null,
    };
}

export type UseUserProfileResult = ReturnType<typeof useUserProfile>;
