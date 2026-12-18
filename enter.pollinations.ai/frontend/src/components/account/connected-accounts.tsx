import {
    Alert,
    Button,
    ClockIcon,
    ConfirmationDialog,
    cn,
    DiscordIcon,
    GitHubIcon,
    GoogleIcon,
    Text,
    Tooltip,
} from "@pollinations/ui";
import { type ReactNode, useEffect, useState } from "react";
import { authClient } from "../../auth.ts";
import { config } from "../../config.ts";
import { CardLoading } from "../layout/dashboard-loading.tsx";
import { AccountCard, accountActionClass } from "./account-card.tsx";
import { discordDisconnectMessage } from "./discord-connection.ts";
import { ProviderIdentity } from "./provider-identity.tsx";

const providers = {
    google: {
        name: "Google",
        Icon: GoogleIcon,
        description: "Add Google as a sign-in method.",
    },
    github: {
        name: "GitHub",
        Icon: GitHubIcon,
        description:
            "Unlock developer quests and community models. This link is permanent.",
    },
    discord: {
        name: "Discord",
        Icon: DiscordIcon,
        description: "Unlock community quests.",
    },
};
type Provider = keyof typeof providers;
type Account = NonNullable<
    Awaited<ReturnType<typeof authClient.listAccounts>>["data"]
>[number] & {
    providerProfile?: {
        name?: string;
        email?: string | null;
        emailVerified: boolean;
        image?: string;
        login?: string;
    };
};

type ConnectionProps = {
    githubUsername: string;
    discordAvailable: boolean;
    signOut: ReactNode;
    signInProvider?: string | null;
    signInAccountId?: string | null;
    signInImage?: string | null;
};

export function ConnectedAccounts(props: ConnectionProps) {
    const [accounts, setAccounts] = useState<Account[]>();
    const [pending, setPending] = useState<Provider>();
    const [error, setError] = useState<string>();
    const [confirmGoogle, setConfirmGoogle] = useState<Account>();

    useEffect(() => {
        let cancelled = false;
        void authClient
            .listAccounts()
            .then(({ data }) => {
                if (cancelled) return;
                if (data) setAccounts(data);
                else setError("Couldn’t load connected accounts.");
            })
            .catch(() => {
                if (!cancelled) setError("Couldn’t load connected accounts.");
            });
        return () => {
            cancelled = true;
        };
    }, []);

    // Older sessions don't record the login; they match its provider.
    const active = accounts?.find(
        (a) =>
            a.providerId === props.signInProvider &&
            (!props.signInAccountId || a.accountId === props.signInAccountId),
    );
    if (!accounts)
        return (
            <>
                {error && props.signOut}
                {error ? (
                    <Alert intent="danger">{error}</Alert>
                ) : (
                    <CardLoading className="h-40" />
                )}
            </>
        );

    const googles = accounts.filter((a) => a.providerId === "google");
    const github = accounts.find((a) => a.providerId === "github");
    const discord = accounts.find((a) => a.providerId === "discord");

    async function connect(provider: Provider) {
        setError(undefined);
        setPending(provider);
        const { error } = await authClient
            .linkSocial({
                provider,
                callbackURL: "/account",
                // Names the provider on the recovery screen.
                errorCallbackURL: `/error?provider=${provider}`,
            })
            .catch(() => ({ error: true }));
        if (error) {
            setError(
                `Couldn’t connect ${providers[provider].name}. Please try again.`,
            );
            setPending(undefined);
        }
    }

    async function disconnect(account: Account) {
        const isGoogle = account.providerId === "google";
        setPending(isGoogle ? "google" : "discord");
        setError(undefined);
        try {
            const { error } = await authClient.unlinkAccount({
                accountId: account.id,
            });
            if (error) throw error;
            setAccounts((current) =>
                current?.filter((a) => a.id !== account.id),
            );
        } catch (error) {
            setError(
                !isGoogle
                    ? discordDisconnectMessage(error)
                    : ["SESSION_NOT_FRESH", "GITHUB_SESSION_REQUIRED"].includes(
                            (error as { code?: string })?.code ?? "",
                        )
                      ? "Sign in again with GitHub before disconnecting Google."
                      : "Couldn’t disconnect Google. Please try again.",
            );
        } finally {
            setConfirmGoogle(undefined);
            setPending(undefined);
        }
    }

    function card(provider: Provider, account?: Account) {
        const { name, Icon, description } = providers[provider];
        const current = account && account === active;
        // Another Google login always keeps a way to sign in.
        const onlyGoogle = googles.length < 2;
        const reason =
            account && provider === "github"
                ? "GitHub stays connected because quests and community models use your GitHub ID."
                : account && provider === "google" && onlyGoogle && !github
                  ? "Google is your only sign-in method."
                  : account &&
                      provider === "google" &&
                      onlyGoogle &&
                      active !== github
                    ? "Sign in with GitHub first to disconnect Google."
                    : undefined;
        const unavailable =
            provider === "discord" &&
            (!props.discordAvailable || config.isolatedStaging);
        const action = account ? "Disconnect" : "Connect";
        return (
            <AccountCard
                logo={
                    <Icon
                        className={
                            provider === "discord"
                                ? "text-social-discord"
                                : undefined
                        }
                    />
                }
                name={name}
                status={
                    account && (
                        <span
                            className={cn(
                                "flex items-center gap-1 text-xs font-medium whitespace-nowrap sm:text-sm",
                                current
                                    ? "text-intent-success-text"
                                    : "text-intent-info-text",
                            )}
                        >
                            <span className="size-1.5 rounded-full bg-current" />
                            {current ? "Current session" : "Connected"}
                        </span>
                    )
                }
                action={
                    current ? (
                        props.signOut
                    ) : reason ? (
                        <Tooltip
                            ariaLabel={`Disconnect ${name} — unavailable`}
                            content={reason}
                            align="center"
                            className="shrink-0 rounded-full"
                            tapEnabled
                        >
                            <Button
                                as="span"
                                intent="commit"
                                className={`${accountActionClass} pointer-events-none opacity-50`}
                            >
                                Disconnect
                            </Button>
                        </Tooltip>
                    ) : (
                        <Button
                            type="button"
                            className={accountActionClass}
                            aria-label={`${action} ${name}`}
                            data-theme={account ? undefined : "accent"}
                            intent={account ? "commit" : undefined}
                            disabled={!!pending || unavailable}
                            loading={pending === provider}
                            onClick={() => {
                                if (!account) void connect(provider);
                                else if (provider === "google")
                                    setConfirmGoogle(account);
                                else void disconnect(account);
                            }}
                        >
                            {action}
                        </Button>
                    )
                }
            >
                {account ? (
                    <>
                        <ProviderDetails
                            key={account.id}
                            account={account}
                            providerName={name}
                            username={
                                provider === "github"
                                    ? props.githubUsername
                                    : undefined
                            }
                            signInImage={
                                current ? props.signInImage : undefined
                            }
                        />
                        <Since date={account.createdAt} />
                    </>
                ) : (
                    <Text size="sm" tone="muted" className="leading-snug">
                        {provider === "google" && googles.length
                            ? "Add another Google account to sign in with."
                            : description}
                    </Text>
                )}
            </AccountCard>
        );
    }

    return (
        <>
            {!active && <div className="flex justify-end">{props.signOut}</div>}
            {error && <Alert intent="danger">{error}</Alert>}
            {googles.map((google) => (
                <div key={google.id} className="contents">
                    {card("google", google)}
                </div>
            ))}
            {card("google")}
            {card("github", github)}
            {card("discord", discord)}
            <ConfirmationDialog
                open={Boolean(confirmGoogle)}
                title="Disconnect Google?"
                confirmLabel="Disconnect Google"
                onCancel={() => setConfirmGoogle(undefined)}
                onConfirm={() =>
                    confirmGoogle && void disconnect(confirmGoogle)
                }
                confirmDisabled={!!pending}
                cancelDisabled={!!pending}
            >
                <Text>
                    {googles.length > 1
                        ? "Use your other Google account"
                        : "Use GitHub"}{" "}
                    to sign in afterwards. Your account, balance and existing
                    sessions stay active. A future sign-in with this Google
                    account may reconnect it if the verified emails match, or
                    create a separate account if they differ.
                </Text>
            </ConfirmationDialog>
        </>
    );
}

function ProviderDetails({
    account,
    providerName,
    username,
    signInImage,
}: {
    account: Account;
    providerName: string;
    username?: string;
    signInImage?: string | null;
}) {
    const [info, setInfo] =
        useState<Awaited<ReturnType<typeof authClient.accountInfo>>["data"]>();
    useEffect(() => {
        // Isolated staging does not retain OAuth tokens or serve account-info.
        if (config.isolatedStaging) return;
        let cancelled = false;
        void authClient
            .accountInfo({ query: { accountId: account.id } })
            .then(({ data }) => {
                if (!cancelled) setInfo(data);
            })
            .catch(() => {
                if (!cancelled) setInfo(null);
            });
        return () => {
            cancelled = true;
        };
    }, [account.id]);
    // Only show identity fields. Provider responses also contain internal claims.
    const profile = info?.data as Record<string, unknown> | undefined;
    const user = info?.user ?? account.providerProfile;
    const handle =
        profile?.login ??
        profile?.username ??
        account.providerProfile?.login ??
        username;
    return (
        <ProviderIdentity
            providerName={providerName}
            scopes={account.scopes ?? []}
            handle={typeof handle === "string" ? handle : undefined}
            name={user?.name}
            email={user?.email}
            verified={user?.emailVerified}
            image={user?.image || signInImage}
            githubId={
                account.providerId === "github" ? account.accountId : undefined
            }
        />
    );
}

export function Since({
    date,
    member = false,
}: {
    date: Date;
    member?: boolean;
}) {
    return (
        <div className="flex items-center gap-1 text-xs text-theme-text-muted">
            <ClockIcon className="size-3.5 shrink-0" />
            {member ? "Member since" : "Connected since"}{" "}
            {new Date(date).toLocaleDateString(undefined, {
                dateStyle: "medium",
            })}
        </div>
    );
}
