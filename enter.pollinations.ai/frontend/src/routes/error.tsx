import { ArrowLeftIcon, ArrowRightIcon, Button } from "@pollinations/ui";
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
        // Better Auth's detail for the error; see OtherGitHub.
        error_description: (search.error_description as string) || "",
    }),
});

// Account-linking errors also need to be shown to signed-in users.
const linkErrors: Record<string, string> = {
    GITHUB_ACCOUNT_ALREADY_CONNECTED:
        "Only one GitHub account can be connected.",
    GOOGLE_ACCOUNT_ALREADY_CONNECTED:
        "Only one Google account can be connected.",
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
    const { error, provider, error_description } = Route.useSearch();
    const { data: session } = authClient.useSession();
    // Recovery screens also show while signed in: Connect, or a switch to
    // another login from AlreadyConnected, keeps the current session.
    if (error === "account_already_linked_to_different_user")
        return <AlreadyConnected provider={provider} />;
    if (error === "EMAIL_ACCOUNT_HAS_GITHUB")
        return <OtherGitHub username={error_description} />;
    const isBanned = isBannedLoginError(error);
    const isStagingInviteOnly = error === "staging_is_invite-only";
    const linkError = Object.hasOwn(linkErrors, error)
        ? linkErrors[error]
        : error && Object.hasOwn(providerNames, provider)
          ? `Couldn’t connect your ${providerNames[provider]} account. Please try again.`
          : undefined;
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

// Connect found the identity on another Pollinations account. Only GitHub
// can sign in to it; Discord has to be disconnected there first.
function AlreadyConnected({ provider }: { provider: string }) {
    // The hint would preselect the Google login of the current account.
    const { signIn, signingInWith, error } = useSocialSignIn("/account", false);
    const github = provider === "github";
    const google = provider === "google";
    return (
        <AuthFlowScreen
            footnote="help"
            title="Already connected"
            description={
                github
                    ? "This GitHub account is already connected to another Pollinations account. Sign in with GitHub to use that account."
                    : google
                      ? "This Google account is already connected to another Pollinations account. Sign in with Google to use that account."
                      : provider === "discord"
                        ? "This Discord account is already connected to another Pollinations account. To connect it here, disconnect it there first."
                        : "That account is already connected to another Pollinations account."
            }
            error={error ?? undefined}
            actions={
                <>
                    {github && (
                        <GitHubSignInButton
                            className="w-full"
                            onClick={() => void signIn("github")}
                            isSigningIn={signingInWith === "github"}
                        />
                    )}
                    {google && (
                        <GoogleSignInButton
                            className="w-full"
                            onClick={() => void signIn("google")}
                            isSigningIn={signingInWith === "google"}
                        />
                    )}
                    <Button
                        as="a"
                        href="/account"
                        intent="neutral"
                        icon={<ArrowLeftIcon />}
                    >
                        Back to my account
                    </Button>
                </>
            }
        />
    );
}

// A new GitHub signed in with the email of an account that already has
// another GitHub. GitHub signs straight back in as the same user, so the
// other one needs a switch on GitHub first.
function OtherGitHub({ username }: { username: string }) {
    const { signIn, signingInWith, error } = useSocialSignIn("/account", false);
    // From the URL: show it only if it is a GitHub username.
    const other = /^[a-z\d][a-z\d-]{0,38}$/i.test(username)
        ? `@${username}`
        : undefined;
    return (
        <AuthFlowScreen
            footnote="help"
            title="You already have an account"
            description={`Your Pollinations account uses a different GitHub account${
                other ? `, ${other}` : ""
            }. Sign in with Google, or switch to ${
                other ?? "that account"
            } on GitHub and sign in with GitHub.`}
            error={error ?? undefined}
            actions={
                <>
                    <GoogleSignInButton
                        className="w-full"
                        onClick={() => void signIn("google")}
                        isSigningIn={signingInWith === "google"}
                        disabled={signingInWith === "github"}
                    />
                    <GitHubSignInButton
                        className="w-full"
                        onClick={() => void signIn("github")}
                        isSigningIn={signingInWith === "github"}
                        disabled={signingInWith === "google"}
                    />
                    <Button
                        as="a"
                        href="/"
                        intent="neutral"
                        icon={<ArrowLeftIcon />}
                    >
                        Back
                    </Button>
                </>
            }
        />
    );
}
