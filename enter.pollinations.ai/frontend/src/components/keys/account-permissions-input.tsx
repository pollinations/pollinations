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
        label: "Manage keys, agents and models",
    },
    {
        id: "machines",
        section: "tools",
        label: "Run hosted sandboxes",
    },
    {
        id: "machines:all",
        section: "tools",
        label: "Manage all account sandboxes and sites",
    },
] as const;

/**
 * Shown wherever a key can get `keys`. The keys it creates or changes stay
 * within its own limits; its agents and models don't.
 */
export function KeysPermissionWarning() {
    return (
        <span className="inline-flex items-center gap-1">
            <WarningIcon
                className="h-3.5 w-3.5 shrink-0 text-intent-warning-text"
                aria-hidden="true"
            />
            Be careful: only allow this for apps you trust. It can see your keys
            (not their secrets), create, change or revoke keys within its own
            limits, and change your agents and models.
        </span>
    );
}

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
                details={
                    id === "keys" || id === "machines:all" ? (
                        <KeysPermissionWarning />
                    ) : undefined
                }
                info={
                    id === "machines" || id === "machines:all" ? (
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
