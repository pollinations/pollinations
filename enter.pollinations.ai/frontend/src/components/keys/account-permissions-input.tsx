import { BeakerIcon, Tooltip, WarningIcon } from "@pollinations/ui";
import { AuthAccessItem } from "@pollinations/ui/auth";
import type { ConsentPermission } from "@shared/auth/authorize-config.ts";

export const accountPermissions = [
    {
        id: "profile",
        section: "account",
        label: "See your name and email",
    },
    {
        id: "usage",
        section: "account",
        label: "See balance, usage, earnings and quests",
    },
    {
        id: "keys",
        section: "account",
        label: "Manage keys and connectors",
    },
    {
        id: "machines",
        section: "tools",
        label: "Run hosted sandboxes and manage sites",
    },
    {
        id: "publish",
        section: "tools",
        label: "Manage agents, models and sites",
    },
] as const;

/** Shown wherever a key can get one of these permissions. */
export const permissionWarnings: Partial<Record<string, string>> = {
    // The keys it creates or changes stay within its own limits; its
    // connectors don't.
    keys: "Only allow this for apps you trust. It can create, change or revoke your keys and connectors.",
    publish:
        "Only allow this for apps you trust. It can edit and delete your agents, models and sites, including private ones.",
};

/** The same optional grants in dashboard keys and connection consent. */
export function AccountPermissionsInput({
    value,
    onChange,
    disabled = false,
    visiblePermissions,
    section,
}: {
    value: ConsentPermission[] | null;
    onChange: (permissions: ConsentPermission[]) => void;
    disabled?: boolean;
    visiblePermissions?: ReadonlySet<string>;
    section: "account" | "tools";
}) {
    return accountPermissions
        .filter(
            (permission) =>
                permission.section === section &&
                (!visiblePermissions || visiblePermissions.has(permission.id)),
        )
        .map(({ id, label }) => (
            <AuthAccessItem
                key={id}
                checked={value?.includes(id) ?? false}
                disabled={disabled}
                details={permissionWarnings[id]}
                info={
                    permissionWarnings[id] ? (
                        <WarningIcon
                            className="ml-1.5 inline-block h-3.5 w-3.5 align-[-0.125em] text-intent-warning-text"
                            aria-hidden="true"
                        />
                    ) : id === "machines" ? (
                        <Tooltip
                            content="Alpha. Experimental and may be unstable."
                            ariaLabel="Sandboxes are in alpha"
                            tapEnabled
                            className="ml-1.5 inline-flex items-center text-intent-info-text"
                        >
                            <span className="inline-flex items-center gap-1 text-xs">
                                <BeakerIcon
                                    className="h-3.5 w-3.5"
                                    aria-hidden="true"
                                />
                                alpha
                            </span>
                        </Tooltip>
                    ) : undefined
                }
                onChange={(checked) =>
                    onChange(
                        checked
                            ? [...new Set([...(value ?? []), id])]
                            : (value ?? []).filter(
                                  (permission) => permission !== id,
                              ),
                    )
                }
            >
                {label}
            </AuthAccessItem>
        ));
}
