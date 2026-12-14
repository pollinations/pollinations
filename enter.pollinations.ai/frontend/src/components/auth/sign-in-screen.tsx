import { Button, OutageNotice, XIcon } from "@pollinations/ui";
import {
    DashboardSignIn,
    GitHubSignInButton,
    GoogleSignInButton,
} from "@pollinations/ui/auth";
import type { ReactNode } from "react";
import { authClient } from "../../auth.ts";
import { useSocialSignIn } from "../../hooks/use-social-sign-in.ts";
import { isOutageStatus, useOutageRetry } from "../../lib/outage.ts";
import { AuthFlowScreen } from "./auth-flow-screen.tsx";

/** The same GitHub or Google sign-in step for Enter's standalone flows. */
export function SignInScreen({
    title,
    subject,
    description,
    children,
    onCancel,
    googleOnly = false,
    stagingOrigin,
    callbackURL,
}: {
    title: string;
    subject?: ReactNode;
    description?: string;
    children?: ReactNode;
    onCancel?: () => void;
    googleOnly?: boolean;
    stagingOrigin?: string;
    callbackURL?: string;
}) {
    const { signIn, signingInWith, error } = useSocialSignIn(callbackURL);
    // The session read failed because Pollinations is down: the user may
    // well be signed in, and signing in would fail too.
    const session = authClient.useSession();
    const outage =
        session.error !== null && isOutageStatus(session.error.status);
    useOutageRetry(outage, "session", () => session.refetch());
    if (outage) {
        return (
            <AuthFlowScreen title={title} subject={subject} footnote="help">
                <OutageNotice retrying />
            </AuthFlowScreen>
        );
    }
    if (stagingOrigin) {
        return (
            <DashboardSignIn
                appName="Staging"
                audience="team"
                onSignIn={() => void signIn("google")}
                isPending={signingInWith === "google"}
                issuer={{
                    cancelHref: stagingOrigin,
                    error: error ?? undefined,
                }}
            />
        );
    }
    return (
        <AuthFlowScreen
            title={title}
            subject={subject}
            description={description}
            error={error}
            errorPaths={["/api/auth/sign-in/social"]}
            onClose={onCancel}
            actions={
                <>
                    {!googleOnly && (
                        <GitHubSignInButton
                            className="w-full"
                            onClick={() => void signIn("github")}
                            isSigningIn={signingInWith === "github"}
                            disabled={signingInWith === "google"}
                        />
                    )}
                    <GoogleSignInButton
                        className="w-full"
                        onClick={() => void signIn("google")}
                        isSigningIn={signingInWith === "google"}
                        disabled={signingInWith === "github"}
                    />
                    {onCancel && (
                        <Button
                            intent="neutral"
                            icon={<XIcon />}
                            onClick={onCancel}
                            disabled={signingInWith !== null}
                        >
                            Cancel
                        </Button>
                    )}
                </>
            }
        >
            {children}
        </AuthFlowScreen>
    );
}
