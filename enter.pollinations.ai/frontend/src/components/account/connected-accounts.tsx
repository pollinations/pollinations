import {
    Alert,
    Button,
    Chip,
    ConfirmationDialog,
    DiscordIcon,
    GitHubIcon,
    GoogleIcon,
    Surface,
    Text,
} from "@pollinations/ui";
import { Fragment, useEffect, useState } from "react";
import { authClient } from "../../auth.ts";
import { config } from "../../config.ts";
import { CardLoading } from "../layout/dashboard-loading.tsx";
import { discordDisconnectMessage } from "./discord-connection.ts";
import { ProfileAvatar } from "./profile-avatar.tsx";

const providers = {
    google: { name: "Google", Icon: GoogleIcon },
    github: { name: "GitHub", Icon: GitHubIcon },
    discord: { name: "Discord", Icon: DiscordIcon },
};
type Provider = keyof typeof providers;
type Account = NonNullable<
    Awaited<ReturnType<typeof authClient.listAccounts>>["data"]
>[number];

type ConnectionProps = {
    githubUsername: string;
    discordAvailable: boolean;
    signInProvider?: string | null;
    signInImage?: string | null;
    verifiedGoogleEmail?: string;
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

    if (!accounts)
        return error ? (
            <Alert intent="danger">{error}</Alert>
        ) : (
            <CardLoading className="h-40" />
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
                    : (error as { code?: string })?.code === "SESSION_NOT_FRESH"
                      ? "Sign in again with GitHub before disconnecting Google."
                      : "Couldn’t disconnect Google. Please try again.",
            );
        } finally {
            setConfirmGoogle(false);
            setPending(undefined);
        }
    }

    const googleReason = !github
        ? "Google is your only sign-in method."
        : props.signInProvider !== "github" && !config.isolatedStaging
          ? "To disconnect Google, sign in with GitHub first."
          : undefined;

    function card(
        provider: Provider,
        account: Account | undefined,
        note?: string,
    ) {
        const { name, Icon } = providers[provider];
        const unavailable =
            config.isolatedStaging ||
            (provider === "discord" && !props.discordAvailable);
        const canChange =
            !unavailable &&
            (!account ||
                provider === "discord" ||
                (provider === "google" && !googleReason));
        const active = account && props.signInProvider === provider;
        return (
            <Surface className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <Icon className="size-5 shrink-0" />
                    <Text tone="strong" weight="semibold">
                        {name}
                    </Text>
                    {account && (
                        <Chip size="sm" intent={active ? "success" : "neutral"}>
                            {active ? "Signed in" : "Connected"}
                        </Chip>
                    )}
                </div>
                {account && (
                    <ProviderDetails
                        key={account.id}
                        account={account}
                        username={
                            provider === "github"
                                ? props.githubUsername
                                : undefined
                        }
                        email={
                            provider === "google"
                                ? props.verifiedGoogleEmail
                                : undefined
                        }
                        image={active ? props.signInImage : undefined}
                    />
                )}
                {note && (
                    <Text size="sm" tone="muted">
                        {note}
                    </Text>
                )}
                {canChange && (
                    <Button
                        type="button"
                        className="self-start"
                        intent={account ? "danger" : "commit"}
                        disabled={!!pending}
                        loading={pending === provider}
                        onClick={() => {
                            if (!account) void connect(provider);
                            else if (provider === "google")
                                setConfirmGoogle(true);
                            else void disconnect(account);
                        }}
                    >
                        {account ? "Disconnect" : "Connect"} {name}
                    </Button>
                )}
            </Surface>
        );
    }

    return (
        <>
            {config.isolatedStaging && (
                <Text size="sm" tone="muted">
                    Staging shows limited profile details. Connections are
                    read-only.
                </Text>
            )}
            {error && <Alert intent="danger">{error}</Alert>}
            <div className="grid gap-3 sm:grid-cols-2">
                {card(
                    "google",
                    google,
                    google ? googleReason : "Add Google as a sign-in method.",
                )}
                {card(
                    "github",
                    github,
                    github
                        ? "Linked permanently for quests and community models."
                        : "Connect GitHub to unlock developer quests. This link is permanent.",
                )}
            </div>
            {card(
                "discord",
                discord,
                !props.discordAvailable
                    ? "Discord linking is unavailable here."
                    : !discord
                      ? "Connect Discord for community features."
                      : undefined,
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

function ProviderDetails({
    account,
    username,
    email,
    image,
}: {
    account: Account;
    username?: string;
    email?: string;
    image?: string | null;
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
    const handle = profile?.login ?? profile?.username ?? username;
    const name = info?.user.name;
    const address = info?.user.email || email;
    const photo = info?.user.image || image;
    const tag = typeof handle === "string" && handle ? `@${handle}` : undefined;
    const label = [name !== handle && name, tag].filter(Boolean).join(" · ");
    const verified = info?.user.email ? info.user.emailVerified : !!email;
    const fields = [
        ["Given name", profile?.given_name],
        ["Family name", profile?.family_name],
        ["Domain", profile?.hd],
        ["Language", profile?.locale],
        ["Profile", profile?.html_url],
        ["Bio", profile?.bio],
        ["Company", profile?.company],
        ["Location", profile?.location],
        ["Website", profile?.blog],
    ] as const;

    return (
        <div className="flex min-w-0 flex-col gap-2 text-sm text-theme-text-muted [overflow-wrap:anywhere]">
            {(photo || label || address) && (
                <div className="flex items-center gap-2">
                    {photo && (
                        <ProfileAvatar
                            name={label || address || account.providerId}
                            src={photo}
                        />
                    )}
                    <div className="min-w-0">
                        {label && (
                            <Text size="sm" tone="strong">
                                {label}
                            </Text>
                        )}
                        {address && (
                            <div>
                                {address}
                                {verified === true && " · Verified"}
                                {verified === false && " · Unverified"}
                            </div>
                        )}
                    </div>
                </div>
            )}
            {info === null && <span>Couldn’t load the latest profile.</span>}
            <details>
                <summary className="cursor-pointer hover:text-theme-text-strong">
                    Details · Linked{" "}
                    {new Date(account.createdAt).toLocaleDateString(undefined, {
                        dateStyle: "medium",
                    })}
                </summary>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                    <dt>Provider ID</dt>
                    <dd className="select-all font-mono">
                        {account.accountId}
                    </dd>
                    {fields.map(([title, value]) =>
                        typeof value === "string" && value ? (
                            <Fragment key={title}>
                                <dt>{title}</dt>
                                <dd>{value}</dd>
                            </Fragment>
                        ) : null,
                    )}
                    <dt>Updated</dt>
                    <dd>
                        {new Date(account.updatedAt).toLocaleDateString(
                            undefined,
                            { dateStyle: "medium" },
                        )}
                    </dd>
                    {account.scopes.length > 0 && (
                        <>
                            <dt>Permissions</dt>
                            <dd>{account.scopes.join(", ")}</dd>
                        </>
                    )}
                </dl>
            </details>
        </div>
    );
}
