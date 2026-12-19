import {
    isOutageError,
    useAccountBalance,
    useAccountKey,
    useAuthActions,
    useAuthState,
} from "@pollinations/sdk/react";
import { useEffect } from "react";
import type { AccountPollenSource } from "../../modules/wallet/AccountPollen.tsx";
import { useUserProfile } from "./use-user-profile.ts";

export type UseAppUserAccountValue = {
    isLoggedIn: boolean;
    /** Start the SDK login flow. */
    login: () => void;
    /** End the session. */
    logout: () => void;
    /** Display name with the menu's fallback applied. */
    displayName: string;
    /** Profile image URL, when available. */
    avatarUrl: string | undefined;
    /** Dashboard destination for the linked avatar. */
    dashboardHref: string;
    /** Top-up page, redirecting back here afterwards. */
    topUpUrl: string;
    /** Key permissions page; undefined without a key id. */
    editKeyUrl: string | undefined;
    /** Balance source for the menu's pollen readout; undefined while unknown. */
    pollenSource: AccountPollenSource | undefined;
};

/**
 * Account data behind the app user menu: the delegated key and (only for an
 * unlimited key that may read it) the wallet, refreshed whenever the tab comes
 * back. Derives the top-up and key-permission links and the pollen readout
 * source. Built on the SDK's account hooks.
 */
export function useAppUserAccount(): UseAppUserAccountValue {
    const { login, logout, enterUrl } = useAuthActions();
    const { isLoggedIn } = useAuthState();
    const { displayName, avatarUrl } = useUserProfile();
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
        login,
        logout,
        displayName: displayName ?? "Connected user",
        avatarUrl,
        dashboardHref: new URL("/pollen", enterUrl).href,
        topUpUrl: topUpUrl.href,
        editKeyUrl: editKeyUrl?.href,
        pollenSource,
    };
}
