import {
    isOutageError,
    useAccountBalance,
    useAccountKey,
    useAccountProfile,
    useAuthActions,
    useAuthState,
} from "@pollinations/sdk/react";
import { useEffect } from "react";
import type { AccountPollenSource } from "../../modules/wallet/AccountPollen.tsx";

export type AppUserAccountOptions = {
    /** Where the linked avatar goes; defaults to the Pollen dashboard. */
    dashboardHref?: string;
};

export type AppUserAccount = {
    isLoggedIn: boolean;
    /** Profile name, else GitHub username, else "Connected user". */
    name: string;
    avatarUrl?: string;
    login: () => void;
    logout: () => void;
    dashboardUrl: string;
    topUpUrl: string;
    /** Key permissions page, once the key id is known. */
    editKeyUrl?: string;
    /** What the menu shows for balance or budget; undefined while unknown. */
    pollenSource?: AccountPollenSource;
};

/**
 * Everything the account menu shows for the signed-in user: profile, wallet or
 * key budget, and the enter.pollinations.ai links. Refreshes the key and
 * balance when the tab becomes visible again.
 */
export function useAppUserAccount({
    dashboardHref,
}: AppUserAccountOptions = {}): AppUserAccount {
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
    const wallet = balance.data?.accountBalance;

    useEffect(() => {
        if (!isLoggedIn) return;
        const onVisible = () => {
            if (document.visibilityState !== "visible") return;
            void key.refresh();
            void balance.refresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () =>
            document.removeEventListener("visibilitychange", onVisible);
    }, [isLoggedIn, key.refresh, balance.refresh]);

    const returnUrl =
        typeof window === "undefined" ? undefined : window.location.href;
    const topUpUrl = new URL("/top-up", enterUrl);
    if (returnUrl) topUpUrl.searchParams.set("redirect", returnUrl);
    const keyId = key.data?.id;
    let editKeyUrl: URL | undefined;
    if (keyId) {
        editKeyUrl = new URL("/edit-key", enterUrl);
        editKeyUrl.searchParams.set("id", keyId);
        if (returnUrl) editKeyUrl.searchParams.set("redirect", returnUrl);
    }

    let pollenSource: AccountPollenSource | undefined;
    if (isOutageError(key.error) || isOutageError(balance.error)) {
        pollenSource = { type: "unavailable" };
    } else if (key.data && key.data.pollenBudget !== null) {
        pollenSource = {
            type: "budget",
            remaining: key.data.pollenBudget,
            generationEnabled: key.data.permissions?.models?.length !== 0,
        };
    } else if (wallet) {
        pollenSource = {
            type: "wallet",
            balances: { paid: wallet.paid, quest: wallet.tier },
        };
    } else if (key.data && !canReadWallet) {
        pollenSource = { type: "budget", remaining: null };
    }

    return {
        isLoggedIn,
        name:
            profile.data?.name ||
            profile.data?.githubUsername ||
            "Connected user",
        avatarUrl: profile.data?.image ?? undefined,
        login,
        logout,
        dashboardUrl: dashboardHref ?? new URL("/pollen", enterUrl).href,
        topUpUrl: topUpUrl.href,
        editKeyUrl: editKeyUrl?.href,
        pollenSource,
    };
}
