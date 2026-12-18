import {
    Alert,
    ArrowRightIcon,
    Button,
    InlineLink,
    Text,
} from "@pollinations/ui";
import { GitHubSignInButton, GoogleSignInButton } from "@pollinations/ui/auth";
import { createFileRoute } from "@tanstack/react-router";
import type { InferResponseType } from "hono/client";
import { useEffect, useState } from "react";
import { apiClient } from "../api.ts";
import { AuthFlowScreen } from "../components/auth/auth-flow-screen.tsx";
import { formatUsd } from "../components/pollen/format-usd.ts";
import { useSocialSignIn } from "../hooks/use-social-sign-in.ts";
import { pageTitle } from "../page-meta.ts";

export const Route = createFileRoute("/merge")({
    head: () => ({ meta: [{ title: pageTitle("/merge") }] }),
    component: MergePage,
});

const mergeApi = apiClient["account-merge"];
type MergeState = InferResponseType<typeof mergeApi.$get, 200>;
type MergeAccount = NonNullable<MergeState["plan"]>["survivor"];

const loginNames: Record<string, string> = {
    github: "GitHub",
    google: "Google",
    discord: "Discord",
};

async function errorMessage(response: { json(): Promise<unknown> }) {
    const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
        message?: string;
    } | null;
    return (
        body?.error?.message ??
        body?.message ??
        "Something went wrong. Please try again."
    );
}

/**
 * Two accounts become one. Each needs a fresh sign-in in this browser: the
 * first starts the merge, the second sees what happens and confirms.
 */
function MergePage() {
    const [state, setState] = useState<MergeState | null>(null);
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [merged, setMerged] = useState(false);
    const { signIn, signingInWith } = useSocialSignIn("/merge", false);

    async function load() {
        const response = await mergeApi.$get();
        if (response.status === 401) {
            window.location.href = "/sign-in?next=/merge";
            return;
        }
        if (!response.ok) return setError(await errorMessage(response));
        setState(await response.json());
    }

    useEffect(() => {
        void load();
    }, []);

    async function post(action: "start" | "confirm") {
        setBusy(true);
        setError(undefined);
        const response = await mergeApi[action].$post();
        setBusy(false);
        if (!response.ok) return setError(await errorMessage(response));
        if (action === "confirm") return setMerged(true);
        await load();
    }

    const signInButtons = (
        <>
            <GitHubSignInButton
                className="w-full"
                onClick={() => void signIn("github")}
                isSigningIn={signingInWith === "github"}
                disabled={signingInWith === "google"}
            />
            <GoogleSignInButton
                className="w-full"
                onClick={() => void signIn("google")}
                isSigningIn={signingInWith === "google"}
                disabled={signingInWith === "github"}
            />
        </>
    );
    const cancel = (
        <InlineLink
            href="/account"
            tone="quiet"
            className="self-center"
            onClick={() => void mergeApi.$delete()}
        >
            Cancel
        </InlineLink>
    );

    if (merged)
        return (
            <AuthFlowScreen
                footnote="back"
                title="Accounts merged"
                description="Your logins, keys, apps and balances are now in one account. Sign in with any of its logins."
                actions={
                    <Button as="a" href="/account" icon={<ArrowRightIcon />}>
                        Go to my account
                    </Button>
                }
            />
        );

    if (!state)
        return (
            <AuthFlowScreen
                footnote="help"
                title="Merge accounts"
                error={error}
                description={error ? undefined : "Loading…"}
            />
        );

    const plan = state.plan;
    if (plan)
        return (
            <AuthFlowScreen
                footnote="help"
                title="Merge accounts"
                description="Everything moves into the older account. The other account closes; its logins sign in to the merged account."
                error={error ?? plan.blockers[0]}
                actions={
                    <>
                        <Button
                            className="w-full"
                            onClick={() => void post("confirm")}
                            disabled={busy || plan.blockers.length > 0}
                        >
                            Merge accounts
                        </Button>
                        {cancel}
                    </>
                }
            >
                <div className="flex flex-col gap-2">
                    <AccountSummary label="Keeps" account={plan.survivor} />
                    <AccountSummary label="Moves in" account={plan.absorbed} />
                    <Alert>
                        <Text size="sm">
                            Merged balance:{" "}
                            {formatUsd(
                                plan.survivor.questBalance +
                                    plan.absorbed.questBalance,
                            )}{" "}
                            Quest,{" "}
                            {formatUsd(
                                plan.survivor.paidBalance +
                                    plan.absorbed.paidBalance,
                            )}{" "}
                            paid.
                        </Text>
                    </Alert>
                </div>
            </AuthFlowScreen>
        );

    if (state.started)
        return (
            <AuthFlowScreen
                footnote="help"
                title="Sign in to your other account"
                description="Sign in to the account you want to merge with this one. You’ll see both accounts before anything changes."
                error={error}
                actions={
                    <>
                        {signInButtons}
                        {cancel}
                    </>
                }
            />
        );

    if (!state.fresh)
        return (
            <AuthFlowScreen
                footnote="help"
                title="Merge accounts"
                description="First, sign in again to confirm this account is yours."
                error={error}
                actions={
                    <>
                        {signInButtons}
                        {cancel}
                    </>
                }
            />
        );

    return (
        <AuthFlowScreen
            footnote="help"
            title="Merge accounts"
            description="Combine this account with another Pollinations account you own: one wallet, every login. Next, you’ll sign in to the other account."
            error={error}
            actions={
                <>
                    <Button
                        className="w-full"
                        icon={<ArrowRightIcon />}
                        onClick={() => void post("start")}
                        disabled={busy}
                    >
                        Continue
                    </Button>
                    {cancel}
                </>
            }
        />
    );
}

function AccountSummary({
    label,
    account,
}: {
    label: string;
    account: MergeAccount;
}) {
    const logins = account.logins.map((login) => loginNames[login] ?? login);
    return (
        <div className="rounded-lg border border-theme-border p-3">
            <Text size="sm" tone="muted">
                {label}
            </Text>
            <Text weight="bold">{account.email}</Text>
            <Text size="sm">
                Since{" "}
                {new Date(account.createdAt).toLocaleDateString(undefined, {
                    month: "short",
                    year: "numeric",
                })}
                {" · "}
                {logins.join(", ") || "No logins"}
                {" · "}
                {account.keys} {account.keys === 1 ? "key" : "keys"}
            </Text>
        </div>
    );
}
