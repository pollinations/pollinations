import {
    Alert,
    BrandMark,
    Button,
    ConfirmationDialog,
    CopyField,
    Field,
    FieldStack,
    GitHubIcon,
    GoogleIcon,
    InlineLink,
    Input,
    Section,
    SignOutIcon,
    Surface,
    Text,
    TrashIcon,
} from "@pollinations/ui";
import { Await, createFileRoute, redirect } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { authClient } from "../auth.ts";
import { accountActionClass } from "../components/account/account-card.tsx";
import {
    ConnectedAccounts,
    Since,
} from "../components/account/connected-accounts.tsx";
import { ConnectedApps } from "../components/account/connected-apps.tsx";
import {
    CardLoading,
    LoadError,
} from "../components/layout/dashboard-loading.tsx";
import { forgetSignInEmail } from "../lib/last-sign-in.ts";
import { Route as DashboardRoute, useDashboardRetry } from "./_dashboard.tsx";

const DELETE_CONFIRMATION = "DELETE";

export const Route = createFileRoute("/_dashboard/account")({
    beforeLoad: ({ context, location }) => {
        if (!context.user && !context.sessionUnavailable) {
            throw redirect({
                to: "/sign-in",
                search: { next: location.href },
            });
        }
    },
    component: AccountPage,
});

function AccountPage() {
    const retry = useDashboardRetry("profile");
    const { user, githubUsername, profile, signInProvider, signInImage } =
        useDeferredValue(DashboardRoute.useLoaderData());
    const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
    const [isSigningOut, setIsSigningOut] = useState(false);
    const [signOutError, setSignOutError] = useState<string | null>(null);

    if (!user) return null;

    async function handleSignOut(): Promise<void> {
        if (isSigningOut) return;
        setIsSigningOut(true);
        setSignOutError(null);
        try {
            const { error } = await authClient.signOut();
            if (error) throw error;
            forgetSignInEmail();
            window.location.href = "/news";
        } catch (error) {
            console.error("Sign out failed:", error);
            setSignOutError("Couldn’t sign out. Please try again.");
            setIsSigningOut(false);
        }
    }

    // Sign out sits on the card of the login in use; an older session that
    // doesn't know it keeps it on the Profile card.
    const onLoginCard =
        signInProvider === "github" || signInProvider === "google";
    const signOut = (
        <Button
            type="button"
            intent="commit"
            icon={<SignOutIcon />}
            loading={isSigningOut}
            className={accountActionClass}
            onClick={() => void handleSignOut()}
        >
            Sign out
        </Button>
    );

    return (
        <>
            <Section title="Profile" panelClassName="gap-3">
                {/* The account itself, not a login: no logo box or action. */}
                <Surface className="flex items-center gap-3 px-3 py-4 sm:gap-4 sm:px-5">
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5 [overflow-wrap:anywhere]">
                        <div className="flex items-center gap-2">
                            <BrandMark
                                aria-hidden="true"
                                className="size-4 shrink-0 text-theme-text-strong"
                            />
                            <Text
                                size="sm"
                                tone="muted"
                                className="leading-snug"
                            >
                                Emails and receipts go to{" "}
                                <span className="text-theme-text-strong">
                                    {user.email}
                                </span>
                            </Text>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <Since date={user.createdAt} member />
                            <CopyField
                                size="sm"
                                label="Copy ID for Pollinations account"
                                value={user.id}
                                display={`${user.id.slice(0, 3)}…${user.id.slice(-3)}`}
                                className="w-auto! gap-2 whitespace-nowrap px-2"
                            />
                        </div>
                    </div>
                    {!onLoginCard && signOut}
                </Surface>
                {signOutError && <Alert intent="danger">{signOutError}</Alert>}
                <Await
                    promise={profile}
                    fallback={<CardLoading className="h-40" />}
                >
                    {(details) =>
                        details ? (
                            <ConnectedAccounts
                                key={user.id}
                                discordAvailable={details.discordAvailable}
                                githubUsername={githubUsername}
                                signInProvider={signInProvider}
                                signInImage={signInImage}
                                signOut={onLoginCard && signOut}
                            />
                        ) : (
                            <>
                                {/* No login card to carry it. */}
                                {onLoginCard && signOut}
                                <LoadError
                                    onRetry={retry}
                                    paths={["/account/profile"]}
                                >
                                    Couldn’t load connection settings.
                                </LoadError>
                            </>
                        )
                    }
                </Await>
            </Section>

            <div id="connectors" className="scroll-mt-6">
                <ConnectedApps />
            </div>

            <Section title="Delete account">
                <Surface className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
                    <Text size="sm" tone="muted">
                        Permanently delete your account, profile, keys, agents
                        and models. Any remaining balance will be lost. This
                        cannot be undone, and deleted data cannot be recovered.
                    </Text>
                    <Button
                        type="button"
                        intent="danger"
                        icon={<TrashIcon />}
                        className="shrink-0 self-start sm:self-center"
                        onClick={() => setDeleteDialogOpen(true)}
                    >
                        Delete account
                    </Button>
                </Surface>
            </Section>

            <DeleteAccountDialog
                open={deleteDialogOpen}
                onOpenChange={setDeleteDialogOpen}
            />
        </>
    );
}

type DeleteAccountDialogProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
};

function DeleteAccountDialog({ open, onOpenChange }: DeleteAccountDialogProps) {
    const [confirmation, setConfirmation] = useState("");
    const [isDeleting, setIsDeleting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    function handleOpenChange(nextOpen: boolean): void {
        if (isDeleting) return;
        if (!nextOpen) {
            setConfirmation("");
            setError(null);
        }
        onOpenChange(nextOpen);
    }

    async function handleDelete(): Promise<void> {
        if (confirmation !== DELETE_CONFIRMATION || isDeleting) return;

        setIsDeleting(true);
        setError(null);

        try {
            const result = await authClient.deleteUser();
            if (result.error) {
                setError(result.error.message || "Account deletion failed.");
                setIsDeleting(false);
                return;
            }
            window.location.assign("/news");
        } catch {
            setError("Account deletion failed. Please try again.");
            setIsDeleting(false);
        }
    }

    return (
        <ConfirmationDialog
            open={open}
            onCancel={() => handleOpenChange(false)}
            onConfirm={() => void handleDelete()}
            title="Delete Pollinations account?"
            confirmLabel={isDeleting ? "Deleting…" : "Delete account"}
            confirmDisabled={confirmation !== DELETE_CONFIRMATION || isDeleting}
            cancelDisabled={isDeleting}
        >
            <Alert intent="danger">
                <div className="divide-y divide-current/20">
                    <section className="pb-3">
                        <h3 className="mb-1 font-bold">What gets deleted</h3>
                        <ul className="list-disc pl-5">
                            <li>
                                Profile, sessions, app connections and API keys
                            </li>
                            <li>Balances, agents and community models</li>
                            <li>Media list, public upload listings and tags</li>
                        </ul>
                        <p className="mt-1">
                            Signing up again won’t restore your balance or
                            reward history.
                        </p>
                    </section>
                    <section className="py-3">
                        <h3 className="mb-1 font-bold">
                            What happens to your files
                        </h3>
                        <p>
                            We queue your uploads for deletion. Media history
                            entries expire within 30 days. Links to shared
                            generated files and cached copies may still work
                            after that.
                        </p>
                    </section>
                    <section className="pt-3">
                        <h3 className="mb-1 font-bold">What we keep</h3>
                        <p>
                            We keep your{" "}
                            <span className="whitespace-nowrap">
                                <GitHubIcon className="inline size-3.5 align-[-2px]" />{" "}
                                GitHub
                            </span>{" "}
                            or{" "}
                            <span className="whitespace-nowrap">
                                <GoogleIcon className="inline size-3.5 align-[-2px]" />{" "}
                                Google ID
                            </span>{" "}
                            with reward records so you can’t earn the same
                            one-time reward twice. We may also keep billing,
                            usage and fraud prevention records. See our{" "}
                            <InlineLink href="https://pollinations.ai/privacy">
                                Privacy Policy
                            </InlineLink>{" "}
                            for retention periods.
                        </p>
                    </section>
                </div>
            </Alert>

            <FieldStack
                label={
                    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <span>
                            Type{" "}
                            <span className="font-mono">
                                {DELETE_CONFIRMATION}
                            </span>{" "}
                            to confirm
                        </span>
                        <span className="text-intent-danger-text">
                            This cannot be undone.
                        </span>
                    </span>
                }
                error={error}
            >
                <Field.Input asChild>
                    <Input
                        value={confirmation}
                        onChange={(event) =>
                            setConfirmation(event.currentTarget.value)
                        }
                        autoComplete="off"
                        spellCheck={false}
                        disabled={isDeleting}
                    />
                </Field.Input>
            </FieldStack>
        </ConfirmationDialog>
    );
}
