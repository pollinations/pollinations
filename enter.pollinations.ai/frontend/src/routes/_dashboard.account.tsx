import {
    Alert,
    Button,
    ConfirmationDialog,
    CopyButton,
    CopyStateIcon,
    DiscordIcon,
    Field,
    FieldStack,
    GitHubIcon,
    GoogleIcon,
    Heading,
    InlineLink,
    Input,
    MailIcon,
    Section,
    SignOutIcon,
    Surface,
    Text,
    TrashIcon,
} from "@pollinations/ui";
import { Await, createFileRoute, redirect } from "@tanstack/react-router";
import { useDeferredValue, useEffect, useState } from "react";
import { authClient } from "../auth.ts";
import { ConnectedApps } from "../components/account/connected-apps.tsx";
import { discordDisconnectMessage } from "../components/account/discord-connection.ts";
import { ProfileAvatar } from "../components/account/profile-avatar.tsx";
import {
    CardLoading,
    LoadError,
} from "../components/layout/dashboard-loading.tsx";
import { Route as DashboardRoute, useDashboardRetry } from "./_dashboard.tsx";

const DELETE_CONFIRMATION = "DELETE";

type DiscordConnection = {
    id: string;
    authAccountId: string;
    username: string | null;
    displayName: string | null;
    avatarUrl: string | null;
};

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
    const { user, githubUsername, profile, signInProvider } = useDeferredValue(
        DashboardRoute.useLoaderData(),
    );
    const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
    const [isSigningOut, setIsSigningOut] = useState(false);
    const [signOutError, setSignOutError] = useState<string | null>(null);

    if (!user) return null;

    const displayName =
        user.name?.trim() || githubUsername || "Pollinations user";

    const provider =
        signInProvider === "google"
            ? "Google"
            : signInProvider === "github"
              ? "GitHub"
              : null;

    async function handleSignOut(): Promise<void> {
        if (isSigningOut) return;
        setIsSigningOut(true);
        setSignOutError(null);
        try {
            const { error } = await authClient.signOut();
            if (error) throw error;
            window.location.href = "/news";
        } catch (error) {
            console.error("Sign out failed:", error);
            setSignOutError("Couldn’t sign out. Please try again.");
            setIsSigningOut(false);
        }
    }

    return (
        <>
            <Section title="Profile">
                <Surface className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 items-center gap-4">
                        <ProfileAvatar
                            name={displayName}
                            src={user.image}
                            large
                        />
                        <div className="min-w-0">
                            <Heading as="h3" size="subsection">
                                {displayName}
                            </Heading>
                            <Text size="sm" tone="muted" className="truncate">
                                {user.email}
                            </Text>
                            {provider && (
                                <span className="mt-1.5 flex items-center gap-1.5 text-sm text-theme-text-base">
                                    {provider === "Google" ? (
                                        <GoogleIcon className="size-4" />
                                    ) : (
                                        <GitHubIcon className="size-4" />
                                    )}
                                    Signed in with {provider}
                                </span>
                            )}
                        </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-3">
                        <CopyButton
                            value={user.id}
                            aria-label="Copy account ID"
                            className="inline-flex items-center gap-1.5 text-sm text-theme-text-base hover:text-theme-text-strong"
                        >
                            {(copied) => (
                                <>
                                    <span
                                        className="size-4 [&>svg]:size-full"
                                        aria-hidden="true"
                                    >
                                        <CopyStateIcon copied={copied} />
                                    </span>
                                    {copied ? "Copied" : "Copy account ID"}
                                </>
                            )}
                        </CopyButton>
                        <Button
                            type="button"
                            intent="commit"
                            icon={<SignOutIcon />}
                            disabled={isSigningOut}
                            className="shrink-0 self-start sm:self-center"
                            onClick={() => void handleSignOut()}
                        >
                            {isSigningOut ? "Signing out…" : "Sign out"}
                        </Button>
                    </div>
                </Surface>
            </Section>

            {signOutError && <Alert intent="danger">{signOutError}</Alert>}

            <Await
                promise={profile}
                fallback={
                    <Section title="Connected accounts">
                        <CardLoading className="h-80 sm:h-46" />
                    </Section>
                }
            >
                {(details) =>
                    details ? (
                        <ConnectedAccounts
                            key={user.id}
                            signInProvider={signInProvider}
                            discordAvailable={details.discordAvailable}
                            githubUsername={
                                user.githubId ? githubUsername : null
                            }
                        />
                    ) : (
                        <Section title="Connected accounts">
                            <LoadError
                                onRetry={retry}
                                paths={["/account/profile"]}
                            >
                                Couldn’t load connection settings.
                            </LoadError>
                        </Section>
                    )
                }
            </Await>

            <div id="connectors" className="scroll-mt-6">
                <ConnectedApps />
            </div>

            <Section title="Need help?">
                <ul className="grid gap-3 text-sm sm:grid-cols-2">
                    <Surface as="li" className="flex min-w-0 items-start gap-2">
                        <DiscordIcon
                            className="mt-1 h-4 w-4 shrink-0 text-theme-text-base"
                            aria-hidden="true"
                        />
                        <Text size="sm" tone="base" className="min-w-0">
                            Get help on{" "}
                            <InlineLink href="https://discord.com/channels/885844321461485618/889573359111774329">
                                Discord
                            </InlineLink>
                        </Text>
                    </Surface>
                    <Surface as="li" className="flex min-w-0 items-start gap-2">
                        <GitHubIcon
                            className="mt-1 h-4 w-4 shrink-0 text-theme-text-base"
                            aria-hidden="true"
                        />
                        <Text size="sm" tone="base" className="min-w-0">
                            Report a bug on{" "}
                            <InlineLink href="https://github.com/pollinations/pollinations/issues">
                                GitHub
                            </InlineLink>
                        </Text>
                    </Surface>
                    <Surface as="li" className="flex min-w-0 items-start gap-2">
                        <MailIcon
                            className="mt-1 h-4 w-4 shrink-0 text-theme-text-base"
                            aria-hidden="true"
                        />
                        <Text size="sm" tone="base" className="min-w-0">
                            General questions:{" "}
                            <ContactEmail email="hello@pollinations.ai" />
                        </Text>
                    </Surface>
                    <Surface as="li" className="flex min-w-0 items-start gap-2">
                        <MailIcon
                            className="mt-1 h-4 w-4 shrink-0 text-theme-text-base"
                            aria-hidden="true"
                        />
                        <Text size="sm" tone="base" className="min-w-0">
                            Billing support:{" "}
                            <ContactEmail email="billing@pollinations.ai" />
                        </Text>
                    </Surface>
                </ul>
            </Section>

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

function ContactEmail({ email }: { email: string }) {
    return (
        <CopyButton
            value={email}
            aria-label={`Copy ${email}`}
            className="polli-link inline-flex max-w-full items-center gap-1.5 text-left align-baseline"
        >
            {(copied) => (
                <>
                    <span className="min-w-0 break-all">{email}</span>
                    <span
                        className="h-3.5 w-3.5 shrink-0 text-theme-text-base [&>svg]:size-full"
                        aria-hidden="true"
                    >
                        <CopyStateIcon copied={copied} />
                    </span>
                </>
            )}
        </CopyButton>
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

function ConnectedAccounts({
    signInProvider,
    discordAvailable,
    githubUsername,
}: {
    signInProvider?: string | null;
    discordAvailable: boolean;
    githubUsername: string | null;
}) {
    const [googleConnected, setGoogleConnected] = useState(false);
    const [discordConnection, setDiscordConnection] = useState<
        DiscordConnection | null | undefined
    >();
    const [pendingConnection, setPendingConnection] = useState<
        "github" | "discord" | null
    >(null);
    const [connectionError, setConnectionError] = useState<string | null>(null);
    useEffect(() => {
        void (async () => {
            try {
                const { data, error } = await authClient.listAccounts();
                if (error) throw error;

                setGoogleConnected(
                    data.some((account) => account.providerId === "google"),
                );
                if (!discordAvailable) return;
                const account = data.find(
                    (account) => account.providerId === "discord",
                );
                if (!account) {
                    setDiscordConnection(null);
                    return;
                }

                const infoResponse = await authClient
                    .accountInfo({
                        query: { accountId: account.id },
                    })
                    .catch(() => null);
                const info = infoResponse?.data;
                const profile = info?.data as
                    | { username?: unknown }
                    | undefined;
                setDiscordConnection({
                    id: account.accountId,
                    authAccountId: account.id,
                    username:
                        typeof profile?.username === "string"
                            ? profile.username
                            : null,
                    displayName: info?.user.name || null,
                    avatarUrl: info?.user.image || null,
                });
            } catch {
                setConnectionError("Could not load connected accounts.");
                setDiscordConnection(null);
            }
        })();
    }, [discordAvailable]);

    const checkingDiscord = discordAvailable && discordConnection === undefined;
    async function handleDiscordConnection(): Promise<void> {
        setPendingConnection("discord");
        setConnectionError(null);

        try {
            if (discordConnection) {
                const { error } = await authClient.unlinkAccount({
                    accountId: discordConnection.authAccountId,
                });
                if (error) {
                    setConnectionError(discordDisconnectMessage(error));
                } else {
                    setDiscordConnection(null);
                }
                return;
            }

            const { error } = await authClient.linkSocial({
                provider: "discord",
                callbackURL: "/account",
            });
            if (error) setConnectionError("Could not connect Discord.");
        } catch {
            setConnectionError(
                discordConnection
                    ? "Could not disconnect Discord."
                    : "Could not connect Discord.",
            );
        } finally {
            setPendingConnection(null);
        }
    }

    // GitHub stays connected once linked: quests and community models key on it.
    async function connectGitHub(): Promise<void> {
        setPendingConnection("github");
        setConnectionError(null);
        const { error } = await authClient
            .linkSocial({ provider: "github", callbackURL: "/account" })
            .catch(() => ({ error: true }));
        if (error) {
            setConnectionError("Could not connect GitHub.");
            setPendingConnection(null);
        }
    }

    return (
        <Section title="Connected accounts">
            {googleConnected && (
                <Surface className="flex items-center gap-3">
                    <GoogleIcon className="size-6 shrink-0" />
                    <div>
                        <Text tone="strong" weight="semibold">
                            Google
                        </Text>
                        <Text size="sm" tone="muted">
                            {signInProvider === "google"
                                ? "Connected · Current session"
                                : "Connected"}
                        </Text>
                    </div>
                </Surface>
            )}
            <Surface className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3">
                    <GitHubIcon className="h-6 w-6 shrink-0" />
                    <div>
                        <Text tone="strong" weight="semibold">
                            GitHub
                        </Text>
                        <Text size="sm" tone="muted">
                            {githubUsername === null
                                ? "Connect GitHub for GitHub quests, apps, community models, and agents."
                                : githubUsername
                                  ? `@${githubUsername}`
                                  : "Connected"}
                            {githubUsername !== null &&
                                signInProvider === "github" &&
                                " · Current session"}
                        </Text>
                    </div>
                </div>
                {githubUsername === null && (
                    <Button
                        type="button"
                        intent="commit"
                        icon={<GitHubIcon />}
                        className="shrink-0 self-start sm:self-center"
                        disabled={pendingConnection === "discord"}
                        loading={pendingConnection === "github"}
                        onClick={() => void connectGitHub()}
                    >
                        {pendingConnection === "github"
                            ? "Working..."
                            : "Connect GitHub"}
                    </Button>
                )}
            </Surface>
            <Surface className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3">
                    {discordConnection?.avatarUrl ? (
                        <img
                            src={discordConnection.avatarUrl}
                            alt="Discord avatar"
                            className="h-10 w-10 shrink-0 rounded-full"
                        />
                    ) : (
                        <DiscordIcon className="h-6 w-6 shrink-0" />
                    )}
                    <div>
                        <Text tone="strong" weight="semibold">
                            Discord
                        </Text>
                        {!checkingDiscord && (
                            <Text size="sm" tone="muted">
                                {!discordAvailable
                                    ? "Discord linking isn't available in this environment."
                                    : discordConnection
                                      ? [
                                            discordConnection.displayName,
                                            discordConnection.username &&
                                                `@${discordConnection.username}`,
                                        ]
                                            .filter(Boolean)
                                            .join(" · ")
                                      : "Connect your Discord identity for community features."}
                            </Text>
                        )}
                        {discordConnection && (
                            <Text size="sm" tone="muted">
                                Discord ID: {discordConnection.id}
                            </Text>
                        )}
                    </div>
                </div>
                <Button
                    type="button"
                    intent={discordConnection ? "danger" : "commit"}
                    icon={<DiscordIcon />}
                    className="shrink-0 self-start sm:self-center"
                    disabled={
                        !discordAvailable ||
                        checkingDiscord ||
                        pendingConnection === "github"
                    }
                    loading={pendingConnection === "discord"}
                    onClick={() => void handleDiscordConnection()}
                >
                    {pendingConnection === "discord"
                        ? "Working..."
                        : discordConnection
                          ? "Disconnect Discord"
                          : checkingDiscord
                            ? "Checking..."
                            : "Connect Discord"}
                </Button>
            </Surface>
            {connectionError && (
                <Text size="sm" tone="muted">
                    {connectionError}
                </Text>
            )}
        </Section>
    );
}
