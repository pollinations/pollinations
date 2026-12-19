import {
    type UseAccountProfileValue,
    useAccountProfile,
    useAuthState,
} from "@pollinations/sdk/react";

export type UseUserProfileValue = {
    isLoggedIn: boolean;
    /** The fetched profile; null while loading or logged out. */
    profile: UseAccountProfileValue["data"];
    /** `name` with a GitHub username fallback; null when neither exists. */
    displayName: string | null;
    /** `image` URL, when the profile carries one. */
    avatarUrl: string | undefined;
    /** One- or two-letter fallback for the avatar, from the display name. */
    initials: string | null;
};

function initialsOf(name: string): string | null {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase() || null;
    const first = parts[0][0] ?? "";
    const last = parts[parts.length - 1][0] ?? "";
    return (first + last).toUpperCase() || null;
}

/**
 * The signed-in user's profile for identity displays: display name, avatar
 * URL and initials, with the loading/logged-out cases collapsed to nulls.
 * Built on the SDK's `useAccountProfile`.
 */
export function useUserProfile(): UseUserProfileValue {
    const { isLoggedIn } = useAuthState();
    const { data: profile } = useAccountProfile({ enabled: isLoggedIn });
    const displayName = isLoggedIn
        ? profile?.name || profile?.githubUsername || null
        : null;
    return {
        isLoggedIn,
        profile: isLoggedIn ? profile : null,
        displayName,
        avatarUrl: isLoggedIn ? (profile?.image ?? undefined) : undefined,
        initials: profile?.name ? initialsOf(profile.name) : null,
    };
}
