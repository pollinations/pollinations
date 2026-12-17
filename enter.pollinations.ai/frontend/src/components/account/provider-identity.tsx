import { CheckIcon, Tooltip, WarningIcon } from "@pollinations/ui";
import { useState } from "react";
import { AccessChips } from "./access-chips.tsx";

export function ProviderIdentity({
    providerName,
    scopes,
    handle,
    name,
    email,
    verified,
    image,
    githubId,
}: {
    providerName: string;
    scopes: readonly string[];
    handle?: string;
    name?: string | null;
    email?: string | null;
    verified?: boolean;
    image?: string | null;
    githubId?: string;
}) {
    const [failedPhoto, setFailedPhoto] = useState<string>();
    const label = [
        name?.toLowerCase() !== handle?.toLowerCase() && name,
        handle && `@${handle}`,
    ]
        .filter(Boolean)
        .join(" · ");
    const address = email?.endsWith("@discord.invalid") ? undefined : email;
    const avatar =
        image ||
        (githubId && /^[0-9]+$/.test(githubId)
            ? `https://avatars.githubusercontent.com/u/${githubId}?s=32`
            : undefined);
    const photo = avatar !== failedPhoto ? avatar : undefined;
    if (!label && !photo && !address)
        return <AccessChips scopes={scopes} connected />;
    const emailHelp =
        verified === true
            ? `Email verified by ${providerName}`
            : verified === false
              ? `Email not verified by ${providerName}`
              : `Email shared by ${providerName}`;
    return (
        <AccessChips scopes={scopes} connected>
            {(label || photo) && (
                <span className="inline-flex max-w-full items-center gap-1.5 text-theme-text-base">
                    {photo && (
                        <img
                            src={photo}
                            alt=""
                            className="size-4 shrink-0 rounded-full object-cover"
                            onError={() => setFailedPhoto(photo)}
                        />
                    )}
                    <span>{label || providerName}</span>
                </span>
            )}
            {address && (label || photo) && (
                <span aria-hidden="true" className="hidden sm:inline">
                    ·
                </span>
            )}
            {address && (
                <Tooltip
                    content={emailHelp}
                    ariaLabel={`${address}, ${emailHelp}`}
                    tapEnabled
                    align="center"
                    displayContents
                    className="min-w-0 max-w-full"
                >
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                        <span className="min-w-0">{address}</span>
                        {verified === true && (
                            <CheckIcon className="size-3.5 shrink-0 text-intent-success-text" />
                        )}
                        {verified === false && (
                            <WarningIcon className="size-3.5 shrink-0 text-intent-warning-text" />
                        )}
                    </span>
                </Tooltip>
            )}
        </AccessChips>
    );
}
