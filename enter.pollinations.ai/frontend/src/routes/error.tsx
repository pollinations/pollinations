import { ArrowRightIcon, Button } from "@pollinations/ui";
import { isBannedLoginError } from "@shared/auth/ban.ts";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { authClient } from "../auth.ts";
import { AuthFlowScreen } from "../components/auth/auth-flow-screen.tsx";
import { SignInScreen } from "../components/auth/sign-in-screen.tsx";
import { config } from "../config.ts";
import { pageTitle } from "../page-meta.ts";

export const Route = createFileRoute("/error")({
    head: () => ({ meta: [{ title: pageTitle("/error") }] }),
    component: ErrorPage,
    validateSearch: (search: Record<string, unknown>) => ({
        error: (search.error as string) || "",
    }),
});

// Account-linking errors also need to be shown to signed-in users.
const linkErrors: Record<string, string> = {
    account_already_linked_to_different_user:
        "That account is already connected to another Pollinations account.",
    GITHUB_ACCOUNT_ALREADY_CONNECTED:
        "Only one GitHub account can be connected.",
    GOOGLE_ACCOUNT_ALREADY_CONNECTED:
        "Only one Google account can be connected.",
    DISCORD_ACCOUNT_ALREADY_CONNECTED:
        "Only one Discord account can be connected.",
    unable_to_link_account:
        "Couldn’t connect that account. Verify its email address and try again.",
};

function ErrorPage() {
    const { error } = Route.useSearch();
    const isBanned = isBannedLoginError(error);
    const isStagingInviteOnly = error === "staging_is_invite-only";
    const linkError = Object.hasOwn(linkErrors, error)
        ? linkErrors[error]
        : undefined;
    const { data: session } = authClient.useSession();
    // A sign-in failure is stale once a session exists (a retried callback,
    // a reused link); account-state errors still apply to the signed-in user.
    if (session?.user && !isBanned && !isStagingInviteOnly && !linkError)
        return <Navigate to="/" replace />;

    if (config.isolatedStaging && !isBanned) {
        return (
            <SignInScreen
                title={
                    isStagingInviteOnly
                        ? "This account isn’t invited"
                        : "Staging sign-in interrupted"
                }
                description={
                    isStagingInviteOnly
                        ? "You still have team access to staging. Choose an invited Google account to open the test dashboard."
                        : "Your team access is still active. Try signing in to the test dashboard again."
                }
                callbackURL={`${config.baseUrl}/account`}
            />
        );
    }

    // "Sign in to Pollinations" opens the sentence; the error line finishes it.
    const message = isBanned
        ? "Your Pollinations account is suspended."
        : isStagingInviteOnly
          ? "Staging is invite-only. Use pollinations.ai to continue."
          : linkError
            ? linkError
            : error === "account_not_linked"
              ? "This email already has a Pollinations account. Sign in with GitHub."
              : // Better Auth's sign-in state cookie lasts 5 minutes.
                error === "state_mismatch"
                ? "Sign-in timed out. Please start again."
                : "Couldn’t sign you in. Please try again.";

    return (
        <AuthFlowScreen
            footnote={isBanned ? "billing" : "help"}
            title={linkError ? "Connect account" : "Sign in to Pollinations"}
            error={message}
            actions={
                // A suspended account has nowhere to go; the footnote is the way out.
                isBanned ? undefined : (
                    <Button
                        as="a"
                        icon={<ArrowRightIcon />}
                        href={linkError ? "/account" : "/"}
                    >
                        {linkError ? "Back to account" : "Go to dashboard"}
                    </Button>
                )
            }
        />
    );
}
