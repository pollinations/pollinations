import {
    type AuthActionsValue,
    isOutageError,
    useAccountBalance,
    useAccountKey,
    useAccountProfile,
    useAuthActions,
    useAuthState,
} from "@pollinations/sdk/react";
import { useCallback, useEffect } from "react";

/**
 * What pollen amount an app user menu can show. Structurally the
 * `AccountPollenSource` the wallet module renders.
 */
export type AppUserAccountPollenSource =
    | {
          type: "wallet";
          balances: { paid: number; quest: number };
      }
    | {
          type: "budget";
          /** The app's remaining budget. `null` = unlimited. */
          remaining?: number | null;
          generationEnabled?: boolean;
      }
    /** Pollinations is down, so the amount can't be read. */
    | { type: "unavailable" };

export type UseAppUserAccountOptions = {
    /** Caller-owned dashboard destination. Defaults to the pollen page. */
    dashboardHref?: string;
    /**
     * Where top-up and permissions links return to. Defaults to the current
     * page URL in a browser, and to no return link during server rendering.
     */
    returnUrl?: string;
    /**
     * Refresh the key and balance when the tab becomes visible again.
     * Defaults to `true`.
     */
    refreshOnVisible?: boolean;
};

export type UseAppUserAccountResult = {
    isLoggedIn: boolean;
    /** Profile name, GitHub username, or `"Connected user"`. */
    displayName: string;
    avatarUrl: string | null | undefined;
    /**
     * Pollen to show, or `undefined` while it is still loading or cannot be
     * shown for this key yet.
     */
    pollenSource: AppUserAccountPollenSource | undefined;
    /** Whether this key may read the owner's wallet balance. */
    canReadWallet: boolean;
    dashboardHref: string;
    topUpHref: string;
    /**
     * Permissions (edit-key) link, present only when the connected key has
     * an id.
     */
    permissionsHref: string | undefined;
    login: AuthActionsValue["login"];
    logout: AuthActionsValue["logout"];
    /** Refresh the connected key and, when readable, the wallet balance. */
    refresh: () => Promise<void>;
};

/**
 * Account logic behind `AppUserMenu`: profile, connected-key budget or
 * wallet balance, and the dashboard, top-up, and permissions links.
 *
 * The wallet is read only for an unlimited key that may read it, and the key
 * and balance refresh when the tab becomes visible again.
 */
export function useAppUserAccount(
    options: UseAppUserAccountOptions = {},
): UseAppUserAccountResult {
    const { dashboardHref, returnUrl, refreshOnVisible = true } = options;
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

    const refreshKey = key.refresh;
    const refreshBalance = balance.refresh;
    const refresh = useCallback(async () => {
        await Promise.all([refreshKey(), refreshBalance()]);
    }, [refreshKey, refreshBalance]);

    useEffect(() => {
        if (!isLoggedIn || !refreshOnVisible) return;
        if (typeof document === "undefined") return;
        const onVisible = () => {
            if (document.visibilityState !== "visible") return;
            void refreshKey();
            void refreshBalance();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () =>
            document.removeEventListener("visibilitychange", onVisible);
    }, [isLoggedIn, refreshOnVisible, refreshKey, refreshBalance]);

    const resolvedReturnUrl =
        returnUrl ??
        (typeof window === "undefined" ? undefined : window.location.href);
    const topUpUrl = new URL("/top-up", enterUrl);
    if (resolvedReturnUrl)
        topUpUrl.searchParams.set("redirect", resolvedReturnUrl);
    const keyId = key.data?.id;
    let permissionsUrl: URL | undefined;
    if (keyId) {
        permissionsUrl = new URL("/edit-key", enterUrl);
        permissionsUrl.searchParams.set("id", keyId);
        if (resolvedReturnUrl)
            permissionsUrl.searchParams.set("redirect", resolvedReturnUrl);
    }

    let pollenSource: AppUserAccountPollenSource | undefined;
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
        displayName:
            profile.data?.name ||
            profile.data?.githubUsername ||
            "Connected user",
        avatarUrl: profile.data?.image,
        pollenSource,
        canReadWallet,
        dashboardHref: dashboardHref ?? new URL("/pollen", enterUrl).href,
        topUpHref: topUpUrl.href,
        permissionsHref: permissionsUrl?.href,
        login,
        logout,
        refresh,
    };
}
