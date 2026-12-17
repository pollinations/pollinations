import { ProfileAvatar } from "./profile-avatar.tsx";

export function ProviderIdentity({
    handle,
    name,
    email,
    verified,
    image,
}: {
    handle?: string;
    name?: string | null;
    email?: string | null;
    verified?: boolean;
    image?: string | null;
}) {
    const label = [
        name?.toLowerCase() !== handle?.toLowerCase() && name,
        handle && `@${handle}`,
    ]
        .filter(Boolean)
        .join(" · ");
    const address = email?.endsWith("@discord.invalid") ? undefined : email;
    if (!image && !label && !address) return null;
    return (
        <div className="flex items-center gap-2 text-sm text-theme-text-muted [overflow-wrap:anywhere]">
            {image && (
                <ProfileAvatar name={label || address || ""} src={image} />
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
