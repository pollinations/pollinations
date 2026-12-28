import {
    isOutageError,
    useAccountBalance,
    useAccountKey,
    useAccountProfile,
    useAuthActions,
    useAuthState,
} from "@pollinations/sdk/react";
import type { AccountPollenSource } from "../modules/wallet/AccountPollen.tsx";
import { useOnTabVisible } from "./use-on-tab-visible.ts";

/**
 * A connected app's account: who is signed in, what they can spend, and the
 * links to manage it. Refreshes when the visitor comes back to the tab.
 */
export function useAppUserAccount() {
    const { login, logout, enterUrl } = useAuthActions();
    const { isLoggedIn } = useAuthState();
    const profile = useAccountProfile({ enabled: isLoggedIn });
    const key = useAccountKey({ enabled: isLoggedIn });
    // The wallet is shown only for an unlimited key that may read it; ask only then.
    const canReadWallet =
        key.data?.pollenBudget === null &&
        (key.data.permissions?.account?.includes("usage") ?? false);
    const balance = useAccountBalance({
        enabled: isLoggedIn && canReadWallet,
    });
    useOnTabVisible(
        () => {
            void key.refresh();
            void balance.refresh();
        },
        { enabled: isLoggedIn },
    );

    const wallet = balance.data?.accountBalance;
    let pollen: AccountPollenSource | undefined;
    if (!isLoggedIn) {
        // The SDK clears the account a render after sign-out; show none of it.
    } else if (isOutageError(key.error) || isOutageError(balance.error)) {
        pollen = { type: "unavailable" };
    } else if (key.data && key.data.pollenBudget !== null) {
        pollen = {
            type: "budget",
            remaining: key.data.pollenBudget,
            generationEnabled: key.data.permissions?.models?.length !== 0,
        };
    } else if (wallet) {
        pollen = {
            type: "wallet",
            balances: { paid: wallet.paid, quest: wallet.tier },
        };
    } else if (key.data && !canReadWallet) {
        pollen = { type: "budget", remaining: null };
    }

    const returnUrl =
        typeof window === "undefined" ? undefined : window.location.href;
    const enterLink = (path: string, params: Record<string, string> = {}) => {
        const url = new URL(path, enterUrl);
        for (const [name, value] of Object.entries(params))
            url.searchParams.set(name, value);
        if (returnUrl) url.searchParams.set("redirect", returnUrl);
        return url.href;
    };
    const keyId = isLoggedIn ? key.data?.id : undefined;
    const shown = isLoggedIn ? profile.data : undefined;

    return {
        isLoggedIn,
        login,
        logout,
        name: shown?.name || shown?.githubUsername || null,
        avatarUrl: shown?.image,
        /** Undefined until there is something to show. */
        pollen,
        dashboardUrl: new URL("/pollen", enterUrl).href,
        topUpUrl: enterLink("/top-up"),
        /** Edits this app key's permissions; undefined until the key loads. */
        editKeyUrl: keyId ? enterLink("/edit-key", { id: keyId }) : undefined,
    };
}

export type UseAppUserAccountResult = ReturnType<typeof useAppUserAccount>;
