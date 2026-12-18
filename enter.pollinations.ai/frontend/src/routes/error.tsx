import { ArrowRightIcon, Button, InlineLink } from "@pollinations/ui";
import { GitHubSignInButton, GoogleSignInButton } from "@pollinations/ui/auth";
import { isBannedLoginError } from "@shared/auth/ban.ts";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { authClient } from "../auth.ts";
import { AuthFlowScreen } from "../components/auth/auth-flow-screen.tsx";
import { useSocialSignIn } from "../hooks/use-social-sign-in.ts";
import { pageTitle } from "../page-meta.ts";

export const Route = createFileRoute("/error")({
    head: () => ({ meta: [{ title: pageTitle("/error") }] }),
    component: ErrorPage,
    validateSearch: (search: Record<string, unknown>) => ({
        error: (search.error as string) || "",
        // Set by Connect, so the recovery screen can name the provider.
        provider: (search.provider as string) || "",
    }),
});

// Account-linking errors also need to be shown to signed-in users.
const linkErrors: Record<string, string> = {
    GITHUB_ACCOUNT_ALREADY_CONNECTED:
        "Only one GitHub account can be connected.",
    DISCORD_ACCOUNT_ALREADY_CONNECTED:
        "Only one Discord account can be connected.",
    unable_to_link_account:
        "Couldn’t connect that account. Verify its email address and try again.",
};

const providerNames: Record<string, string> = {
    github: "GitHub",
    google: "Google",
    discord: "Discord",
};

function ErrorPage() {
    const { error, provider } = Route.useSearch();
    if (error === "account_already_linked_to_different_user")
        return <AlreadyConnected provider={provider} />;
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

    // "Sign in to Pollinations" opens the sentence; the error line finishes it.
    const message = isBanned
        ? "Your Pollinations account is suspended."
        : isStagingInviteOnly
          ? "This account doesn’t have access to staging. Try an invited Google or GitHub account."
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
                        href={
                            linkError || isStagingInviteOnly ? "/account" : "/"
                        }
                    >
                        {linkError
                            ? "Back to account"
                            : isStagingInviteOnly
                              ? "Try another account"
                              : "Go to dashboard"}
                    </Button>
                )
            }
        />
    );
}

// Connect found the identity on another Pollinations account: the user most
// likely owns both, so offer that account's sign-in instead of a dead end.
function AlreadyConnected({ provider }: { provider: string }) {
    // The hint would preselect the Google login of the current account.
    const { signIn, signingInWith, error } = useSocialSignIn(
        "/account?switched=1",
        false,
    );
    const name = providerNames[provider];
    // Discord cannot sign in; its account is reached through GitHub or Google.
    const github = provider !== "google";
    const google = provider !== "github";
    return (
        <AuthFlowScreen
            footnote="help"
            title="Already connected"
            description={`${name ? `This ${name}` : "That"} account is connected to another Pollinations account. ${
                github && google
                    ? "Sign in to that account with GitHub or Google."
                    : "Sign in to use that account."
            }`}
            error={error ?? undefined}
            actions={
                <>
                    {github && (
                        <GitHubSignInButton
                            className="w-full"
                            onClick={() => void signIn("github")}
                            isSigningIn={signingInWith === "github"}
                            disabled={signingInWith === "google"}
                        />
                    )}
                    {google && (
                        <GoogleSignInButton
                            className="w-full"
                            onClick={() => void signIn("google")}
                            isSigningIn={signingInWith === "google"}
                            disabled={signingInWith === "github"}
                        />
                    )}
                    <InlineLink href="/merge" className="self-center">
                        Merge the two accounts instead
                    </InlineLink>
                    <InlineLink
                        href="/account"
                        tone="quiet"
                        className="self-center"
                    >
                        Back to my account
                    </InlineLink>
                </>
            }
        />
    );
}
