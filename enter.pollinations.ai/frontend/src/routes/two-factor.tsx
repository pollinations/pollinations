import { Button, KeyIcon } from "@pollinations/ui";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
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
    const [expired, setExpired] = useState(false);
    if (expired)
        return (
            <AuthFlowScreen
                title="Your sign-in expired"
                actions={
                    <Button as="a" href={returnTo} intent="commit">
                        Sign in again
                    </Button>
                }
            />
        );

    return (
        <TwoFactorCode
            action="Verify"
            submitIcon={<KeyIcon />}
            submitIntent="commit"
            allowRecovery
            onSubmit={async (code, recovery) => {
                const result = recovery
                    ? await authClient.twoFactor.verifyBackupCode({ code })
                    : await authClient.twoFactor.verifyTotp({ code });
                if (result.error?.code === "INVALID_TWO_FACTOR_COOKIE") {
                    setExpired(true);
                    return;
                }
                if (result.error) throw new Error(factorError(result.error));
                window.location.replace(returnTo);
            }}
        >
            {(form, actions) => (
                <AuthFlowScreen
                    title="Verify your sign-in"
                    size="md"
                    actions={actions}
                >
                    {form}
                </AuthFlowScreen>
            )}
        </TwoFactorCode>
    );
}
