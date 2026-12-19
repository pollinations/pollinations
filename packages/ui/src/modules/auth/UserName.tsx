import { useUserProfile } from "../../hooks/sdk/use-user-profile.ts";

export type UserNameProps = { className?: string };

/**
 * Renders the user's display name. Falls back to GitHub username when the
 * `profile` scope was not granted (or `name` is empty). `null` when logged
 * out, or when neither name nor GitHub username is available.
 */
export function UserName({ className }: UserNameProps) {
    const { isLoggedIn, displayName } = useUserProfile();
    if (!isLoggedIn || !displayName) return null;
    return (
        <span data-polli="user-name" className={className}>
            {displayName}
        </span>
    );
}
