import { useAccountProfile, useAuthState } from "@pollinations/sdk/react";

export function initials(name: string): string | null {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase() || null;
    const first = parts[0][0] ?? "";
    const last = parts[parts.length - 1][0] ?? "";
    return (first + last).toUpperCase() || null;
}

/**
 * The signed-in user's display name (falling back to the GitHub username),
 * avatar image and initials. Everything is `null` when logged out.
 */
export function useUserProfile(): {
    isLoggedIn: boolean;
    name: string | null;
    displayName: string | null;
    image: string | null;
    initials: string | null;
} {
    const { isLoggedIn } = useAuthState();
    const { data: profile } = useAccountProfile({ enabled: isLoggedIn });
    if (!isLoggedIn) {
        return {
            isLoggedIn,
            name: null,
            displayName: null,
            image: null,
            initials: null,
        };
    }
    const name = profile?.name || null;
    return {
        isLoggedIn,
        name,
        displayName: name || profile?.githubUsername || null,
        image: profile?.image || null,
        initials: name ? initials(name) : null,
    };
}
