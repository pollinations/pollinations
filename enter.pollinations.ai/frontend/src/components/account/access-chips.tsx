import {
    AccountIcon,
    Chip,
    DiscordIcon,
    KeyIcon,
    MailIcon,
    ShieldCheckIcon,
    Tooltip,
} from "@pollinations/ui";

import type { ReactNode } from "react";

const access = {
    Profile: {
        Icon: AccountIcon,
        help: "Pollinations can read your profile, including your name and picture.",
    },
    Email: {
        Icon: MailIcon,
        help: "Pollinations can read your email address and its verification status.",
    },
    Identity: {
        Icon: ShieldCheckIcon,
        help: "Pollinations can identify your Google account when you sign in.",
    },
    Servers: {
        Icon: DiscordIcon,
        help: "Pollinations can see which Discord servers you belong to.",
    },
};
const scopeNames = new Map<string, keyof typeof access>([
    ["profile", "Profile"],
    ["identify", "Profile"],
    ["read:user", "Profile"],
    ["https://www.googleapis.com/auth/userinfo.profile", "Profile"],
    ["email", "Email"],
    ["user:email", "Email"],
    ["https://www.googleapis.com/auth/userinfo.email", "Email"],
    ["openid", "Identity"],
    ["guilds", "Servers"],
]);

export function AccessChips({
    scopes,
    connected,
    children,
}: {
    children?: ReactNode;
    scopes: readonly string[];
    connected: boolean;
}) {
    const labels = new Set(
        scopes.map((scope) => scopeNames.get(scope) ?? scope),
    );
    if (children) {
        // Profile details already identify the account. Keep unrelated grants visible.
        labels.delete("Identity");
        labels.delete("Profile");
        labels.delete("Email");
    }
    if (!labels.size && !children) return null;
    return (
        <div className="flex flex-wrap items-center gap-1 text-xs text-theme-text-muted sm:gap-1.5 sm:text-sm">
            {children ?? (
                <span className="max-sm:basis-full sm:mr-1">
                    {connected ? "Access granted" : "Access requested"}
                </span>
            )}
            {Array.from(labels, (label) => {
                const { Icon, help } = Object.hasOwn(access, label)
                    ? access[label as keyof typeof access]
                    : { Icon: KeyIcon, help: label };
                return (
                    <Tooltip
                        key={label}
                        content={help}
                        ariaLabel={label}
                        tapEnabled
                        align="center"
                    >
                        <Chip
                            intent="neutral"
                            size="md"
                            className="max-w-52 max-sm:px-1.5 max-sm:text-xs"
                        >
                            <Icon className="size-3 shrink-0 sm:size-3.5" />
                            <span className="truncate">{label}</span>
                        </Chip>
                    </Tooltip>
                );
            })}
        </div>
    );
}
