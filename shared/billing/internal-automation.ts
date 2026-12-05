import type { UserBalance } from "./balance.ts";

// The one Pollinations-owned account: the legacy image and text APIs, GitHub
// automation, monitors and bots. It pays nothing, so no wallet is read,
// reserved or debited for it; its usage keeps its price for reporting.
export const INTERNAL_AUTOMATION_USER_ID = "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt";

export function isInternalAutomationAccount(
    userId: string | undefined,
): boolean {
    return userId === INTERNAL_AUTOMATION_USER_ID;
}

/** SQL NULL is an empty bucket. An omitted field needs a fresh wallet read. */
export function balanceFromAuthenticatedUser(user: {
    tierBalance?: number | null;
    packBalance?: number | null;
    questPollenRestricted?: boolean | null;
}): UserBalance | undefined {
    if (
        user.tierBalance === undefined ||
        user.packBalance === undefined ||
        user.questPollenRestricted === undefined
    )
        return undefined;

    return {
        tierBalance: user.tierBalance ?? 0,
        packBalance: user.packBalance ?? 0,
        questPollenRestricted: user.questPollenRestricted === true,
    };
}
