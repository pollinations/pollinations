import { InlineLink, OutageNotice } from "@pollinations/ui";
import { AuthFlowLayout } from "@pollinations/ui/auth";
import { StagingBar } from "@shared/staging-bar.tsx";
import type { ComponentProps } from "react";
import { authClient } from "../../auth.ts";
import { config } from "../../config.ts";
import {
    type AccountBalance,
    useAccountBalance,
} from "../../hooks/use-account-balance.ts";
import { useOutage, useOutageRetry } from "../../lib/outage.ts";
import { REFUND_POLICY_URL, TERMS_URL } from "../pollen/pollen-balance.tsx";
import { AuthAccountIdentity } from "./auth-account-identity.tsx";

// Footnote links stay quiet like the shared legal notice.
export const footnotes = {
    // Use AuthFlowLayout's shared legal notice.
    legal: undefined,
    dashboard: (
        <>
            Manage your Pollinations account on the{" "}
            <InlineLink href="/" tone="quiet">
                dashboard
            </InlineLink>
            .
        </>
    ),
    back: (
        <>
            <InlineLink href="/" tone="quiet">
                Back to the dashboard
            </InlineLink>
            .
        </>
    ),
    help: (
        <>
            Need help?{" "}
            <InlineLink
                href="https://discord.gg/k9F7SyTgqn"
                tone="quiet"
                showIcon={false}
            >
                Ask on Discord
            </InlineLink>
            .
        </>
    ),
    // The top-up page: who to ask and the terms of buying.
    payment: (
        <>
            Payment help:{" "}
            <InlineLink
                href="mailto:billing@pollinations.ai"
                tone="quiet"
                showIcon={false}
            >
                billing@pollinations.ai
            </InlineLink>
            {" · "}
            <InlineLink href={TERMS_URL} tone="quiet" showIcon={false}>
                Terms
            </InlineLink>
            {" · "}
            <InlineLink href={REFUND_POLICY_URL} tone="quiet" showIcon={false}>
                Refund
            </InlineLink>
        </>
    ),
    billing: (
        <>
            If you think this is a mistake, contact{" "}
            <InlineLink
                href="mailto:billing@pollinations.ai"
                tone="quiet"
                showIcon={false}
            >
                billing@pollinations.ai
            </InlineLink>
            .
        </>
    ),
};

type AuthFlowScreenProps = Omit<
    ComponentProps<typeof AuthFlowLayout>,
    "headerAction" | "footnote"
> & {
    /** Consent keeps "legal"; results say "back", errors say "help". */
    footnote?: keyof typeof footnotes;
    /** Wallet the screen already loads; skips the shared balance request. */
    balance?: AccountBalance | null;
    /** Identity top-up link. Defaults to returning here; `null` on the top-up page. */
    topUpHref?: string | null;
    accountHref?: string;
    /** The requests behind `error`: their 5xx or no response shows the outage notice instead. */
    errorPaths?: readonly string[];
};

function returnToTopUpHref(): string {
    return typeof window === "undefined"
        ? "/top-up"
        : `/top-up?${new URLSearchParams({ redirect: window.location.href })}`;
}

/** Enter auth-flow screen: a signed-in user always sees their identity and balances. */
export function AuthFlowScreen({
    balance,
    topUpHref,
    accountHref,
    footnote,
    error,
    errorPaths = [],
    children,
    ...props
}: AuthFlowScreenProps) {
    const { data: session } = authClient.useSession();
    const outage = useOutage(errorPaths) && Boolean(error);
    // Only a reload repeats the step that failed.
    useOutageRetry(outage, "page", () => window.location.reload());
    const user = session?.user;
    const fetchedBalance = useAccountBalance(
        Boolean(user) && balance === undefined,
    );
    return (
        <AuthFlowLayout
            {...props}
            error={outage ? undefined : error}
            footnote={
                footnote
                    ? footnotes[footnote]
                    : user
                      ? footnotes.dashboard
                      : undefined
            }
            // Standalone pages follow the system theme; the switch lives on the dashboard.
            headerAction={
                user ? (
                    <AuthAccountIdentity
                        user={user}
                        balance={balance ?? fetchedBalance}
                        accountHref={accountHref}
                        topUpHref={
                            topUpHref === null
                                ? undefined
                                : (topUpHref ?? returnToTopUpHref())
                        }
                    />
                ) : undefined
            }
        >
            {config.isolatedStaging && <StagingBar />}
            {outage && <OutageNotice retrying />}
            {children}
        </AuthFlowLayout>
    );
}
