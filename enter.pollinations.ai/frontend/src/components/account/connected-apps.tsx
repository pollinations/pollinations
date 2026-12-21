import {
    Alert,
    AppIcon,
    BotIcon,
    Button,
    InlineLink,
    LockIcon,
    matchesSearch,
    NoMatches,
    SearchInput,
    Section,
    Text,
} from "@pollinations/ui";
import { useCallback, useEffect, useState } from "react";
import { accountClient } from "../../api.ts";
import { LoadError, SectionContent } from "../layout/dashboard-loading.tsx";
import { AccountCard, accountActionClass } from "./account-card.tsx";

const summaries = new Map([
    ["gmail", "Search your inbox and draft emails."],
    ["github", "Work with repositories, issues and pull requests."],
    ["googlecalendar", "Check your schedule and manage events."],
    ["notion", "Find and update pages in your workspace."],
    ["googlesheets", "Read and update spreadsheets."],
    ["slack", "Find conversations and post messages."],
]);

type Connection = {
    id: string;
    toolkit: string;
    name: string | null;
    description?: string;
    logo: string | null;
    alias: string | null;
};

type Toolkit = {
    slug: string;
    name: string;
    description: string;
    logo: string | null;
};

function readableSlug(slug: string): string {
    return slug
        .split(/[_-]/)
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join(" ");
}

function errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

type AppCardProps = {
    slug: string;
    name: string;
    logo: string | null;
    description: string;
    alias?: string | null;
    pending: boolean;
    onAction: () => void;
    connected?: boolean;
};

function AppCard({
    slug,
    name,
    logo,
    description,
    alias,
    pending,
    onAction,
    connected = false,
}: AppCardProps) {
    const [failedLogo, setFailedLogo] = useState<string>();
    const actionLabel = connected ? "Disconnect" : "Connect";
    return (
        <AccountCard
            name={name}
            logo={
                logo && logo !== failedLogo ? (
                    <img
                        src={logo}
                        alt=""
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={() => setFailedLogo(logo)}
                        className="rounded-md bg-[#fff] object-contain p-0.5"
                    />
                ) : (
                    <AppIcon />
                )
            }
            action={
                <Button
                    type="button"
                    className={accountActionClass}
                    intent={connected ? "danger" : "commit"}
                    loading={pending}
                    aria-label={`${actionLabel} ${name} app`}
                    onClick={onAction}
                >
                    {actionLabel}
                </Button>
            }
        >
            <Text size="sm" tone="muted" className="line-clamp-2 leading-snug">
                {summaries.get(slug) ?? description}
            </Text>
            {alias && (
                <Text size="sm" tone="muted">
                    {alias}
                </Text>
            )}
        </AccountCard>
    );
}

export function ConnectedApps() {
    const [connections, setConnections] = useState<Connection[]>([]);
    const [toolkits, setToolkits] = useState<Toolkit[]>([]);
    const [loadedSearch, setLoadedSearch] = useState<string | null>(null);
    const [search, setSearch] = useState("");
    const [pendingId, setPendingId] = useState<string | null>(null);
    const [connectionsLoading, setConnectionsLoading] = useState(true);
    const [toolkitsLoading, setToolkitsLoading] = useState(true);
    const [connectionsError, setConnectionsError] = useState<string | null>(
        null,
    );
    const [toolkitsError, setToolkitsError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const loadConnections = useCallback(async () => {
        const response = await accountClient.integrations.$get();
        if (!response.ok) throw new Error("Could not load connected apps.");
        setConnections(
            ((await response.json()) as { data: Connection[] }).data,
        );
    }, []);

    const loadToolkits = useCallback(async (query = "") => {
        const response = await accountClient.integrations.toolkits.$get({
            query: query ? { search: query } : {},
        });
        if (!response.ok) throw new Error("Could not load available apps.");
        return ((await response.json()) as { data: Toolkit[] }).data;
    }, []);

    useEffect(() => {
        void loadConnections()
            .catch((loadError) =>
                setConnectionsError(
                    errorMessage(loadError, "Could not load connected apps."),
                ),
            )
            .finally(() => setConnectionsLoading(false));
    }, [loadConnections]);

    useEffect(() => {
        const query = search.trim();
        let cancelled = false;
        const timeout = window.setTimeout(() => {
            setToolkitsError(null);
            setToolkitsLoading(true);
            void loadToolkits(query)
                .then((results) => {
                    if (cancelled) return;
                    setToolkits(results);
                })
                .catch((searchError) => {
                    if (!cancelled) {
                        setToolkits([]);
                        setToolkitsError(
                            errorMessage(searchError, "Could not search apps."),
                        );
                    }
                })
                .finally(() => {
                    if (!cancelled) {
                        setLoadedSearch(query);
                        setToolkitsLoading(false);
                    }
                });
        }, 200);

        return () => {
            cancelled = true;
            window.clearTimeout(timeout);
        };
    }, [loadToolkits, search]);

    async function connect(toolkit: string) {
        setPendingId(toolkit);
        setActionError(null);
        try {
            const response = await accountClient.integrations.$post({
                json: { toolkit },
            });
            if (!response.ok) throw new Error("Could not connect this app.");
            window.location.assign(
                ((await response.json()) as { redirectUrl: string })
                    .redirectUrl,
            );
        } catch (connectError) {
            setActionError(
                errorMessage(connectError, "Could not connect this app."),
            );
            setPendingId(null);
        }
    }

    async function disconnect(connection: Connection) {
        setPendingId(connection.id);
        setActionError(null);
        try {
            const response = await accountClient.integrations[":id"].$delete({
                param: { id: connection.id },
            });
            if (!response.ok) {
                throw new Error("Could not disconnect this app.");
            }
            setConnections((current) =>
                current.filter(({ id }) => id !== connection.id),
            );
        } catch (disconnectError) {
            setActionError(
                errorMessage(disconnectError, "Could not disconnect this app."),
            );
        } finally {
            setPendingId(null);
        }
    }

    const connectedToolkits = new Set(
        connections.map(({ toolkit }) => toolkit),
    );
    const availableToolkits = toolkits.filter(
        ({ slug }) => !connectedToolkits.has(slug),
    );
    const displayedToolkits = search.trim()
        ? availableToolkits
        : availableToolkits.slice(0, 6);
    const searchQuery = search.trim();
    const searching = toolkitsLoading || loadedSearch !== searchQuery;
    const displayedConnections = connections.filter((connection) =>
        matchesSearch(searchQuery, [
            connection.name,
            connection.alias,
            connection.toolkit,
        ]),
    );

    return (
        <Section title="Connected apps" panelClassName="gap-3">
            <Text size="sm" tone="muted">
                Give your Pollinations agents access to your apps.
            </Text>
            <div className="flex flex-wrap items-center gap-2">
                <SearchInput
                    trimOnBlur
                    className="min-w-[min(100%,16rem)] flex-1"
                    label="Search apps"
                    value={search}
                    onChange={setSearch}
                />
                <InlineLink
                    href="https://composio.dev/toolkits"
                    size="sm"
                    className="shrink-0"
                >
                    Browse all apps
                </InlineLink>
            </div>

            {actionError && <Alert intent="danger">{actionError}</Alert>}
            {connectionsError && (
                <LoadError
                    onRetry={() =>
                        loadConnections().then(() => setConnectionsError(null))
                    }
                    paths={["/account/integrations"]}
                >
                    {connectionsError}
                </LoadError>
            )}

            {toolkitsError && (
                <LoadError
                    onRetry={() =>
                        loadToolkits(search.trim()).then((results) => {
                            setToolkits(results);
                            setToolkitsError(null);
                        })
                    }
                    paths={["/account/integrations/toolkits"]}
                >
                    {toolkitsError}
                </LoadError>
            )}

            <SectionContent
                loading={
                    connectionsLoading ||
                    (searching && displayedConnections.length === 0)
                }
            >
                <div className="flex flex-col gap-3" aria-live="polite">
                    {!connectionsLoading &&
                        displayedConnections.map((connection) => {
                            const toolkit = toolkits.find(
                                ({ slug }) => slug === connection.toolkit,
                            );
                            const name =
                                connection.name ||
                                toolkit?.name ||
                                readableSlug(connection.toolkit);
                            return (
                                <AppCard
                                    key={connection.id}
                                    slug={connection.toolkit}
                                    name={name}
                                    logo={
                                        connection.logo || toolkit?.logo || null
                                    }
                                    alias={connection.alias}
                                    description={
                                        connection.description ||
                                        toolkit?.description ||
                                        `Use ${name} with Pollinations agents.`
                                    }
                                    pending={pendingId === connection.id}
                                    onAction={() => void disconnect(connection)}
                                    connected
                                />
                            );
                        })}
                    {!searching &&
                        !connectionsLoading &&
                        !connectionsError &&
                        !toolkitsError &&
                        displayedToolkits.map((toolkit) => (
                            <AppCard
                                key={toolkit.slug}
                                slug={toolkit.slug}
                                name={toolkit.name}
                                logo={toolkit.logo}
                                description={toolkit.description}
                                pending={pendingId === toolkit.slug}
                                onAction={() => void connect(toolkit.slug)}
                            />
                        ))}
                    {!connectionsLoading &&
                        !searching &&
                        !connectionsError &&
                        !toolkitsError &&
                        displayedConnections.length === 0 &&
                        displayedToolkits.length === 0 &&
                        (searchQuery ? (
                            <NoMatches
                                things="apps"
                                query={searchQuery}
                                onClear={() => setSearch("")}
                            />
                        ) : (
                            <Text size="sm" tone="muted">
                                No more apps to show. Search for another app to
                                connect.
                            </Text>
                        ))}
                </div>
            </SectionContent>

            <footer className="space-y-2 px-1">
                <Text
                    size="sm"
                    tone="muted"
                    className="flex items-start gap-1.5 leading-5"
                >
                    <BotIcon
                        className="mt-0.5 size-4 shrink-0"
                        aria-hidden="true"
                    />
                    <span>
                        Enable “Connectors” in your agent, then try “Summarize
                        my unread Gmail.” Hosted agents ask you to connect
                        separately for each agent.
                        <br />
                        Powered by{" "}
                        <InlineLink href="https://composio.dev" size="sm">
                            Composio
                        </InlineLink>
                    </span>
                </Text>
                <Text
                    size="sm"
                    tone="muted"
                    className="flex items-start gap-1.5 leading-5"
                >
                    <LockIcon
                        className="mt-0.5 size-4 shrink-0"
                        aria-hidden="true"
                    />
                    <span>
                        Review each app’s permissions before connecting.
                        <br />
                        If the 10-minute sign-in link expires, select “Connect”
                        again.
                    </span>
                </Text>
            </footer>
        </Section>
    );
}
