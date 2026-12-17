import {
    Alert,
    Button,
    Chip,
    ClockIcon,
    ConfirmationDialog,
    DiscordIcon,
    GitHubIcon,
    GoogleIcon,
    Surface,
    Text,
    Tooltip,
} from "@pollinations/ui";
import { type ReactNode, useEffect, useState } from "react";
import { authClient } from "../../auth.ts";
import { config } from "../../config.ts";
import { CardLoading } from "../layout/dashboard-loading.tsx";
import { AccessChips } from "./access-chips.tsx";
import { discordDisconnectMessage } from "./discord-connection.ts";
import { ProviderIdentity } from "./provider-identity.tsx";

export const accountActionClass =
    "w-24 shrink-0 whitespace-nowrap px-2 sm:w-28";

// These are the default scopes requested by Enter's Better Auth providers.
// Linked accounts always use their own grants.
const providers = {
    google: {
        name: "Google",
        Icon: GoogleIcon,
        request: ["profile", "email", "openid"],
        description: "Add Google as a sign-in method.",
    },
    github: {
        name: "GitHub",
        Icon: GitHubIcon,
        request: ["read:user", "user:email"],
        description:
            "Connect GitHub to unlock developer quests and community models. This link is permanent.",
    },
    discord: {
        name: "Discord",
        Icon: DiscordIcon,
        request: ["identify", "email"],
        description: "Connect Discord to unlock community quests.",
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
    signInImage?: string | null;
};

export function ConnectedAccounts(props: ConnectionProps) {
    const [accounts, setAccounts] = useState<Account[]>();
    const [pending, setPending] = useState<Provider>();
    const [error, setError] = useState<string>();
    const [confirmGoogle, setConfirmGoogle] = useState(false);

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

    const active = accounts?.find((a) => a.providerId === props.signInProvider);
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

    const google = accounts.find((a) => a.providerId === "google");
    const github = accounts.find((a) => a.providerId === "github");
    const discord = accounts.find((a) => a.providerId === "discord");

    async function connect(provider: Provider) {
        setError(undefined);
        setPending(provider);
        const { error } = await authClient
            .linkSocial({ provider, callbackURL: "/account" })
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
            setConfirmGoogle(false);
            setPending(undefined);
        }
    }

    function card(provider: Provider, account?: Account) {
        const { name, Icon, request } = providers[provider];
        const current = account && account === active;
        const reason =
            account && provider === "github"
                ? "GitHub stays connected because quests and community models use your GitHub ID."
                : account && provider === "google" && !github
                  ? "Google is your only sign-in method."
                  : account && provider === "google" && active !== github
                    ? "Sign in with GitHub first to disconnect Google."
                    : undefined;
        const unavailable =
            provider === "discord" &&
            (!props.discordAvailable || config.isolatedStaging);
        const action = account ? "Disconnect" : "Connect";
        return (
            <Surface className="flex flex-col gap-1.5 py-3">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 sm:flex sm:justify-between">
                    <div className="contents sm:flex sm:min-w-0 sm:flex-wrap sm:items-center sm:gap-x-2 sm:gap-y-1">
                        <div className="flex flex-wrap items-center gap-1 sm:gap-2">
                            <div className="flex items-center gap-1.5 sm:gap-2">
                                <Icon className="size-5 shrink-0" />
                                <Text tone="strong" weight="semibold">
                                    {name}
                                </Text>
                            </div>
                            {account && (
                                <Chip
                                    size="sm"
                                    intent={current ? "success" : "info"}
                                >
                                    <span className="size-1.5 rounded-full bg-current" />
                                    {current ? "Current session" : "Connected"}
                                </Chip>
                            )}
                        </div>
                        {account && (
                            <div className="col-span-2 row-start-2">
                                <Since date={account.createdAt} />
                            </div>
                        )}
                    </div>
                    {current ? (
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
                                    setConfirmGoogle(true);
                                else void disconnect(account);
                            }}
                        >
                            {action}
                        </Button>
                    )}
                </div>
                {account ? (
                    <ProviderDetails
                        key={account.id}
                        account={account}
                        providerName={name}
                        username={
                            provider === "github"
                                ? props.githubUsername
                                : undefined
                        }
                        signInImage={current ? props.signInImage : undefined}
                    />
                ) : (
                    <AccessChips scopes={request} connected={false} />
                )}
            </Surface>
        );
    }

    return (
        <>
            {!active && <div className="flex justify-end">{props.signOut}</div>}
            {error && <Alert intent="danger">{error}</Alert>}
            {card("google", google)}
            {card("github", github)}
            {card("discord", discord)}
            {(!google || !github || !discord) && (
                <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
                    {!google && <ConnectionTip provider="google" />}
                    {!github && <ConnectionTip provider="github" />}
                    {!discord && <ConnectionTip provider="discord" />}
                </div>
            )}
            {google && (
                <ConfirmationDialog
                    open={confirmGoogle}
                    title="Disconnect Google?"
                    confirmLabel="Disconnect Google"
                    onCancel={() => setConfirmGoogle(false)}
                    onConfirm={() => void disconnect(google)}
                    confirmDisabled={!!pending}
                    cancelDisabled={!!pending}
                >
                    <Text>
                        Use GitHub to sign in afterwards. Your account, balance
                        and existing sessions stay active. A future Google
                        sign-in may reconnect this account if the verified
                        emails match, or create a separate account if they
                        differ.
                    </Text>
                </ConfirmationDialog>
            )}
        </>
    );
}

function ConnectionTip({ provider }: { provider: Provider }) {
    const { Icon, description } = providers[provider];
    return (
        <p className="flex items-start gap-1.5">
            <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{description}</span>
        </p>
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
            <ClockIcon className="size-3.5" />
            {member ? "Member" : "Connected"} since{" "}
            {new Date(date).toLocaleDateString(undefined, {
                dateStyle: "medium",
            })}
        </div>
    );
}
