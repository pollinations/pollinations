import { ProfileAvatar } from "./profile-avatar.tsx";

export type PollinationsProfile = {
    name: string;
    email: string;
    image?: string | null;
};

export function ProviderIdentity({
    pollinations,
    handle,
    name,
    email,
    verified,
    image,
}: {
    pollinations: PollinationsProfile;
    handle?: string;
    name?: string | null;
    email?: string | null;
    verified?: boolean;
    image?: string | null;
}) {
    const display = pollinations.name.replace(/^@/, "").toLowerCase();
    const tag =
        handle && handle.toLowerCase() !== display ? `@${handle}` : undefined;
    const label = [name !== pollinations.name && name !== handle && name, tag]
        .filter(Boolean)
        .join(" · ");
    const address =
        email &&
        !email.endsWith("@discord.invalid") &&
        email.toLowerCase() !== pollinations.email.toLowerCase()
            ? email
            : undefined;
    const photo = image !== pollinations.image ? image : undefined;
    if (!photo && !label && !address) return null;
    return (
        <div className="flex items-center gap-2 text-sm text-theme-text-muted [overflow-wrap:anywhere]">
            {photo && (
                <ProfileAvatar
                    name={label || address || pollinations.name}
                    src={photo}
                />
            )}
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                {label && (
                    <span className="font-semibold text-theme-text-strong">
                        {label}
                    </span>
                )}
                {address && (
                    <span>
                        {address}
                        {verified === true && " · Verified"}
                        {verified === false && " · Unverified"}
                    </span>
                )}
            </div>
        </div>
    );
}
