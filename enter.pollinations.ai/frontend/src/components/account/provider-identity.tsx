import {
    AccountIcon,
    CheckIcon,
    Chip,
    MailIcon,
    Tooltip,
    WarningIcon,
} from "@pollinations/ui";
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
                <Chip
                    intent="neutral"
                    size="md"
                    className="max-w-full max-sm:px-1.5 max-sm:text-xs"
                >
                    {photo ? (
                        <img
                            src={photo}
                            alt=""
                            className="size-4 shrink-0 rounded-full object-cover"
                            onError={() => setFailedPhoto(photo)}
                        />
                    ) : (
                        <AccountIcon className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">{label || providerName}</span>
                </Chip>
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
                    <Chip
                        intent="neutral"
                        size="md"
                        className="max-w-full max-sm:px-1.5 max-sm:text-xs"
                    >
                        <MailIcon className="size-3.5 shrink-0" />
                        <span className="truncate">{address}</span>
                        {verified === true && (
                            <CheckIcon className="size-3.5 shrink-0 text-intent-success-text" />
                        )}
                        {verified === false && (
                            <WarningIcon className="size-3.5 shrink-0 text-intent-warning-text" />
                        )}
                    </Chip>
                </Tooltip>
            )}
        </AccessChips>
    );
}
