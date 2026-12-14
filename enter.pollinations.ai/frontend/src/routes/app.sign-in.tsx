import { ArrowRightIcon, Button, RefreshIcon } from "@pollinations/ui";
import { AuthModalLoading, DashboardSignIn } from "@pollinations/ui/auth";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { STAGING_GATE } from "../../../src/staging-client.ts";
import { authClient } from "../auth.ts";
import { AuthFlowScreen } from "../components/auth/auth-flow-screen.tsx";
import { SignInScreen } from "../components/auth/sign-in-screen.tsx";
import { oauthSignInCallback } from "../lib/oauth-sign-in.ts";
import { parseAppUrl, ReturnToApp } from "../lib/return-to-app.tsx";
import { pageTitle } from "../page-meta.ts";

export const Route = createFileRoute("/app/sign-in")({
    validateSearch: (search: Record<string, unknown>) => ({
        client_id: typeof search.client_id === "string" ? search.client_id : "",
        redirect_uri:
            typeof search.redirect_uri === "string" ? search.redirect_uri : "",
    }),
    head: () => ({ meta: [{ title: pageTitle("/app/sign-in") }] }),
    component: AppSignIn,
});

// Enter registers only internal OAuth clients. Identify the destination by
// its signed callback host. Each app still checks its own role requirement.
function AppSignIn() {
    const { client_id, redirect_uri } = Route.useSearch();
    const staging = client_id === STAGING_GATE.clientId;
    const title = staging
        ? "Sign in to Pollinations Staging"
        : "Sign in to Pollinations";
    const { data: session, isPending } = authClient.useSession();
    // Signed-out background checks can set isPending again.
    const [sessionChecked, setSessionChecked] = useState(!isPending);
    if (!isPending && !sessionChecked) setSessionChecked(true);
    const user = session?.user;
    // The issuer signs the whole query. "invalid" means the server knows no
    // such client (hand-typed or expired link); "unreachable" means the
    // check itself failed and can be retried.
    const [client, setClient] = useState<
        "valid" | "loading" | "invalid" | "unreachable"
    >("loading");
    const [lookupAttempt, setLookupAttempt] = useState(0);
    const [continuation, setContinuation] = useState<
        "idle" | "pending" | "invalid" | "error"
    >("idle");
    useEffect(() => {
        let cancelled = false;
        setClient("loading");
        void authClient.oauth2
            .publicClientPrelogin({ client_id })
            .then(({ data }) => {
                if (cancelled) return;
                setClient(data?.client_name ? "valid" : "invalid");
            })
            .catch(() => {
                if (!cancelled) setClient("unreachable");
            });
        return () => {
            cancelled = true;
        };
    }, [client_id, lookupAttempt]);

    const parsedRedirect = parseAppUrl(redirect_uri);
    const redirectHost = parsedRedirect ? new URL(parsedRedirect).host : "";

    if (!sessionChecked || client === "loading")
        return staging ? (
            <DashboardSignIn
                appName="Staging"
                audience="team"
                isPending
                issuer={{ cancelHref: STAGING_GATE.origin }}
                onSignIn={() => {}}
            />
        ) : (
            <AuthModalLoading title={title} />
        );

    if (client === "unreachable") {
        return (
            <AuthFlowScreen
                footnote="help"
                title={title}
                error="Couldn’t check this sign-in link."
                errorPaths={["/api/auth/oauth2/public-client-prelogin"]}
                actions={
                    <Button
                        icon={<RefreshIcon />}
                        onClick={() =>
                            setLookupAttempt((attempt) => attempt + 1)
                        }
                    >
                        Try again
                    </Button>
                }
            />
        );
    }

    // The dashboard that sent the link issues a fresh one; a link with no
    // callback address falls back to this dashboard. Always a way out.
    if (client === "invalid" || continuation === "invalid") {
        return (
            <AuthFlowScreen
                footnote="help"
                title={title}
                error="This sign-in link is invalid or has expired. Open the dashboard again to get a new one."
                actions={
                    parsedRedirect ? (
                        <ReturnToApp
                            returnUrl={new URL(parsedRedirect).origin}
                        />
                    ) : (
                        <Button as="a" icon={<ArrowRightIcon />} href="/">
                            Go to dashboard
                        </Button>
                    )
                }
            />
        );
    }

    const callbackURL =
        typeof window === "undefined"
            ? undefined
            : oauthSignInCallback(window.location.href);

    async function confirmAccount() {
        setContinuation("pending");
        try {
            const { data, error } = await authClient.oauth2.continue({
                selected: true,
            });
            if (!error && data?.url) return;
            if (error && error.status >= 400 && error.status < 500) {
                setContinuation("invalid");
                return;
            }
        } catch {
            // A network failure can be retried from the same account screen.
        }
        setContinuation("error");
    }

    if (user && session.session.googleVerified) {
        const error =
            continuation === "error"
                ? "Couldn’t continue. Please try again."
                : undefined;
        if (staging) {
            return (
                <DashboardSignIn
                    appName="Staging"
                    audience="team"
                    issuer={{
                        email: user.email,
                        cancelHref: STAGING_GATE.origin,
                        error,
                    }}
                    isPending={continuation === "pending"}
                    onSignIn={confirmAccount}
                />
            );
        }
        return (
            <AuthFlowScreen
                title="Continue"
                description={`Signed in as ${user.email}. Continue to ${redirectHost}?`}
                accountHref="/account"
                error={error}
                errorPaths={["/api/auth/oauth2/continue"]}
                actions={
                    <Button
                        icon={<ArrowRightIcon />}
                        loading={continuation === "pending"}
                        onClick={() => void confirmAccount()}
                    >
                        Continue
                    </Button>
                }
            />
        );
    }

    return (
        <SignInScreen
            googleOnly
            stagingOrigin={staging ? STAGING_GATE.origin : undefined}
            title={title}
            // No full stop: after a host it reads as part of the address.
            description={`Use the Google account that matches your Pollinations email to continue to ${redirectHost}`}
            callbackURL={callbackURL}
        />
    );
}
