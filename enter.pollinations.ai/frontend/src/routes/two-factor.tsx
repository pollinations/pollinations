import { InlineLink } from "@pollinations/ui";
import { createFileRoute } from "@tanstack/react-router";
import { authClient } from "../auth.ts";
import { AuthFlowScreen } from "../components/auth/auth-flow-screen.tsx";
import {
    factorError,
    TwoFactorCode,
} from "../components/auth/two-factor-code.tsx";
import { pageTitle } from "../page-meta.ts";

export const Route = createFileRoute("/two-factor")({
    head: () => ({ meta: [{ title: pageTitle("/two-factor") }] }),
    validateSearch: (search: Record<string, unknown>) => {
        let returnTo = "/account";
        if (
            typeof search.returnTo === "string" &&
            search.returnTo.startsWith("/")
        ) {
            try {
                const url = new URL(search.returnTo, window.location.origin);
                if (
                    url.origin === window.location.origin &&
                    url.pathname !== "/two-factor"
                )
                    returnTo = search.returnTo;
            } catch {}
        }
        return { returnTo };
    },
    component: TwoFactorPage,
});

function TwoFactorPage() {
    const { returnTo } = Route.useSearch();
    return (
        <AuthFlowScreen
            title="Verify your sign-in"
            description="Enter a code to sign in to Pollinations."
        >
            <TwoFactorCode
                action="Verify and continue"
                allowRecovery
                onSubmit={async (code, recovery) => {
                    const result = recovery
                        ? await authClient.twoFactor.verifyBackupCode({ code })
                        : await authClient.twoFactor.verifyTotp({ code });
                    if (result.error)
                        throw new Error(factorError(result.error));
                    window.location.replace(returnTo);
                }}
            />
            <InlineLink href={returnTo} tone="quiet">
                Start sign-in again
            </InlineLink>
        </AuthFlowScreen>
    );
}
