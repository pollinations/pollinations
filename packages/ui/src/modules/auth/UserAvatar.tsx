import { useUserProfile } from "../../hooks/sdk/use-user-profile.ts";
import { cn } from "../../lib/cn.ts";

export type UserAvatarProps = {
    size?: "sm" | "md" | "lg";
    className?: string;
};

const sizeClass = {
    sm: "polli:w-6 polli:h-6 polli:text-xs",
    md: "polli:w-9 polli:h-9 polli:text-sm",
    lg: "polli:w-12 polli:h-12 polli:text-base",
} as const;

/** Avatar from `profile.image`, or initials from `profile.name`. `null` otherwise. */
export function UserAvatar({ size = "md", className }: UserAvatarProps) {
    const { isLoggedIn, profile, avatarUrl, initials } = useUserProfile();
    if (!isLoggedIn) return null;

    const base = cn(
        "polli:inline-flex polli:items-center polli:justify-center polli:rounded-full polli:overflow-hidden polli:bg-theme-bg-pale polli:text-theme-text-strong polli:font-semibold polli:select-none",
        sizeClass[size],
        className,
    );

    if (avatarUrl) {
        return (
            <img
                data-polli="user-avatar"
                src={avatarUrl}
                alt={profile?.name ?? ""}
                className={base}
            />
        );
    }
    if (!initials) return null;
    return (
        <div
            data-polli="user-avatar"
            role="img"
            aria-label={profile?.name ?? undefined}
            className={base}
        >
            {initials}
        </div>
    );
}
