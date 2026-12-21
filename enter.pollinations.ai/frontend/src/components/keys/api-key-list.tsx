import {
    AppIcon,
    Button,
    Chip,
    CodeIcon,
    CopyField,
    GlobeIcon,
    IconButton,
    InlineLink,
    KeyChip,
    KeyIcon,
    PencilIcon,
    RefreshIcon,
    Section,
    Surface,
    TabButton,
    TerminalIcon,
    TokensIcon,
    Tooltip,
    XIcon,
} from "@pollinations/ui";
import { formatDistanceToNowStrict } from "date-fns";
import type { FC } from "react";
import { useState } from "react";
import { resourceActionError } from "../../lib/resource-action-error.ts";
import { CopyDocs } from "../copy-docs.tsx";
import { CardLoading } from "../layout/dashboard-loading.tsx";
import { ResourceCardHeader } from "../resource-card-header.tsx";
import { ApiKeyDialog } from "./api-key-dialog.tsx";
import { EditApiKeyDialog } from "./edit-api-key-dialog.tsx";
import { DeleteConfirmation } from "./key-delete-confirmation.tsx";
import { filterKeys, type KeySort, sortKeys } from "./key-filter-sort.ts";
import { KeyListToolbar } from "./key-list-toolbar.tsx";
import { RotateKeyDialog } from "./key-rotate-dialog.tsx";
import { isAppKey, readRedirectUris } from "./key-type.ts";
import { LimitsBadge, shortLocale } from "./limits-badge.tsx";
import { ModelsBadge } from "./models-badge.tsx";
import type { ApiKey, ApiKeyManagerProps } from "./types.ts";

const accountPermissionLabels: Record<string, string> = {
    profile: "Profile",
    usage: "Usage",
    keys: "Admin",
    machines: "Machines",
};

const KEY_TABS = [
    { value: "secret", label: "Secret" },
    { value: "app", label: "App" },
] as const;

type KeyTab = (typeof KEY_TABS)[number]["value"];

export const ApiKeyList: FC<
    ApiKeyManagerProps & {
        /** The open tab; the keys page keeps it in the address. */
        tab: KeyTab;
        onTabChange: (tab: KeyTab) => void;
    }
> = ({
    apiKeys,
    tab: keyTab,
    onTabChange,
    onCreate,
    onUpdate,
    onDelete,
    onRotate,
    onRefresh,
}) => {
    const [keyCreateOpen, setKeyCreateOpen] = useState(false);
    const [appCreateOpen, setAppCreateOpen] = useState(false);
    const [deletingKey, setDeletingKey] = useState<ApiKey | null>(null);
    const [editingKey, setEditingKey] = useState<ApiKey | null>(null);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [isDeleting, setIsDeleting] = useState(false);
    // Hidden at once: the list still holds them until its refresh lands.
    const [deletedIds, setDeletedIds] = useState<string[]>([]);
    const [rotatingKey, setRotatingKey] = useState<ApiKey | null>(null);
    const [query, setQuery] = useState("");
    const [sort, setSort] = useState<KeySort>("created");

    async function handleEdit(apiKey: ApiKey): Promise<void> {
        // The list is as old as the page; API calls since then spent the budget.
        const latest = await onRefresh?.().catch(() => undefined);
        setEditingKey(latest?.find((key) => key.id === apiKey.id) ?? apiKey);
    }

    async function handleDelete(): Promise<void> {
        if (!deletingKey || isDeleting) return;
        setIsDeleting(true);
        setDeleteError(null);
        try {
            await onDelete(deletingKey.id);
            setDeletedIds((ids) => [...ids, deletingKey.id]);
            setDeletingKey(null);
        } catch (error) {
            setDeleteError(
                resourceActionError(
                    "delete",
                    isAppKey(deletingKey) ? "the app key" : "the secret key",
                    error,
                ),
            );
        } finally {
            setIsDeleting(false);
        }
    }

    const now = Date.now();
    const visibleKeys = (apiKeys ?? []).filter(
        (k) =>
            !deletedIds.includes(k.id) &&
            (!k.expiresAt || new Date(k.expiresAt).getTime() > now),
    );

    function renderKeyCard(apiKey: ApiKey) {
        const isApp = isAppKey(apiKey);
        const keyLabel = isApp ? "app key" : "secret key";
        // An app key's settings are the app's settings. Names go in the
        // action labels so cards can be told apart without sight of the
        // title (button lists, voice control).
        const keyName = apiKey.name?.trim();
        const editLabel = keyName
            ? isApp
                ? `Edit app ${keyName}`
                : `Edit secret key ${keyName}`
            : isApp
              ? "Edit app"
              : "Edit secret key";
        const rotateLabel = keyName
            ? `Rotate secret key ${keyName}`
            : "Rotate secret key";
        const deleteLabel = keyName
            ? `Delete ${keyLabel} ${keyName}`
            : `Delete ${keyLabel}`;
        const plaintextKey = apiKey.metadata?.plaintextKey as
            | string
            | undefined;
        const redirectUrisMeta = readRedirectUris(apiKey.metadata);
        const primaryRedirectUri = redirectUrisMeta[0] || "";
        const extraRedirectUriCount = Math.max(0, redirectUrisMeta.length - 1);
        const earningsEnabled = apiKey.metadata?.earningsEnabled === true;
        const accountPermissions = apiKey.permissions?.account ?? [];

        return (
            <Surface
                key={apiKey.id}
                className="transition-colors hover:bg-surface-opaque/90"
            >
                <ResourceCardHeader
                    icon={
                        <>
                            {isApp ? (
                                <AppIcon className="h-4 w-4" />
                            ) : (
                                <KeyIcon className="h-4 w-4" />
                            )}
                            <span className="sr-only">
                                {isApp ? "App key" : "Secret key"}
                            </span>
                        </>
                    }
                    title={apiKey.name}
                    actions={
                        <>
                            <IconButton
                                intent="info"
                                title={editLabel}
                                tooltip={editLabel}
                                tooltipAlign="center"
                                tooltipClampToViewport={false}
                                aria-haspopup="dialog"
                                onClick={() => handleEdit(apiKey)}
                            >
                                <PencilIcon className="h-4 w-4" />
                            </IconButton>
                            {!isApp && apiKey.enabled !== false && (
                                <IconButton
                                    intent="info"
                                    title={rotateLabel}
                                    tooltip={rotateLabel}
                                    tooltipAlign="center"
                                    tooltipClampToViewport={false}
                                    aria-haspopup="dialog"
                                    onClick={() => setRotatingKey(apiKey)}
                                >
                                    <RefreshIcon className="h-4 w-4" />
                                </IconButton>
                            )}
                            <IconButton
                                intent="danger"
                                title={deleteLabel}
                                tooltip={deleteLabel}
                                tooltipAlign="center"
                                tooltipClampToViewport={false}
                                aria-haspopup="dialog"
                                onClick={() => {
                                    setDeleteError(null);
                                    setDeletingKey(apiKey);
                                }}
                            >
                                <XIcon className="h-4 w-4" />
                            </IconButton>
                        </>
                    }
                />
                <div className="mt-1 min-w-0">
                    <KeyChip
                        prefix={apiKey.start ?? ""}
                        value={isApp ? plaintextKey : undefined}
                        label="Copy app key"
                    />
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                    <span>
                        <span className="text-theme-text-muted">Created: </span>
                        <span className="text-theme-text-muted">
                            {formatDistanceToNowStrict(apiKey.createdAt, {
                                addSuffix: false,
                                locale: shortLocale,
                            })}
                        </span>
                    </span>
                    <span>
                        <span className="text-theme-text-muted">Used: </span>
                        <span className="text-theme-text-muted">
                            {apiKey.lastRequest
                                ? formatDistanceToNowStrict(
                                      new Date(apiKey.lastRequest),
                                      {
                                          addSuffix: false,
                                          locale: shortLocale,
                                      },
                                  )
                                : "never"}
                        </span>
                    </span>
                    {isApp && primaryRedirectUri && (
                        <span className="inline-flex min-w-0 items-center gap-1">
                            <span className="text-theme-text-muted">
                                Redirect:{" "}
                            </span>
                            <InlineLink
                                href={primaryRedirectUri}
                                className="inline-flex min-w-0 max-w-[200px] items-center"
                            >
                                <span className="truncate">
                                    {primaryRedirectUri.replace(
                                        /^https?:\/\//,
                                        "",
                                    )}
                                </span>
                            </InlineLink>
                            {extraRedirectUriCount > 0 && (
                                <Tooltip
                                    content={
                                        <span className="block whitespace-pre-line">
                                            Additional redirects
                                            {"\n"}
                                            {redirectUrisMeta
                                                .slice(1)
                                                .map((uri) =>
                                                    uri.replace(
                                                        /^https?:\/\//,
                                                        "",
                                                    ),
                                                )
                                                .join("\n")}
                                        </span>
                                    }
                                    displayContents
                                >
                                    <span className="text-xs font-medium tabular-nums text-theme-text-strong">
                                        +{extraRedirectUriCount}
                                    </span>
                                </Tooltip>
                            )}
                        </span>
                    )}
                    {isApp && (
                        <Chip
                            intent={earningsEnabled ? "success" : "neutral"}
                            size="sm"
                            className={
                                earningsEnabled
                                    ? undefined
                                    : "bg-ink-100 text-theme-text-muted"
                            }
                        >
                            Earnings {earningsEnabled ? "on" : "off"}
                        </Chip>
                    )}
                    {!isApp && (
                        <>
                            <LimitsBadge
                                expiresAt={
                                    apiKey.expiresAt
                                        ? new Date(apiKey.expiresAt)
                                        : null
                                }
                                pollenBudget={apiKey.pollenBalance}
                            />
                            {apiKey.questPollenOnly && (
                                <span className="text-theme-text-muted">
                                    Quest balance only
                                </span>
                            )}
                            <span className="flex items-center gap-1">
                                <span className="text-theme-text-muted">
                                    Models:
                                </span>
                                <ModelsBadge permissions={apiKey.permissions} />
                            </span>
                            {accountPermissions.length > 0 && (
                                <span className="flex items-center gap-1">
                                    <span className="text-theme-text-muted">
                                        Account:
                                    </span>
                                    {accountPermissions.map((permission) => {
                                        const badge = (
                                            <Chip
                                                key={permission}
                                                intent="neutral"
                                                size="sm"
                                            >
                                                {accountPermissionLabels[
                                                    permission
                                                ] ?? permission}
                                            </Chip>
                                        );
                                        return permission === "keys" ? (
                                            <Tooltip
                                                key={permission}
                                                content="Manage keys, agents and models."
                                                ariaLabel="Admin: Manage keys, agents and models."
                                            >
                                                {badge}
                                            </Tooltip>
                                        ) : (
                                            badge
                                        );
                                    })}
                                </span>
                            )}
                        </>
                    )}
                </div>
            </Surface>
        );
    }

    const keyAction = (
        <Button
            intent="commit"
            type="button"
            icon={<KeyIcon />}
            aria-haspopup="dialog"
            onClick={() => setKeyCreateOpen(true)}
        >
            Create
        </Button>
    );
    const appAction = (
        <Button
            intent="commit"
            type="button"
            icon={<AppIcon />}
            aria-haspopup="dialog"
            onClick={() => setAppCreateOpen(true)}
        >
            Create
        </Button>
    );

    // The open tab's keys and Create; the two tabs differ only in these.
    const secret = keyTab === "secret";
    const tabKeys = visibleKeys.filter((apiKey) => isAppKey(apiKey) !== secret);
    const tabAction = secret ? keyAction : appAction;
    // Create and the empty state follow the keys the tab has, not the search.
    const shownKeys = sortKeys(filterKeys(tabKeys, query), sort);

    return (
        <>
            {/* Secret and app keys share one card: tab buttons switch
                between them, with the open tab's Create on the same row. */}
            <Section
                title="Keys"
                id="api-keys"
                action={<CopyDocs section={secret ? "api" : "byop"} />}
            >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap gap-1.5">
                        {KEY_TABS.map(({ value, label }) => (
                            <TabButton
                                key={value}
                                active={keyTab === value}
                                onClick={() => onTabChange(value)}
                                ariaLabel={label}
                            >
                                {label}
                            </TabButton>
                        ))}
                    </div>
                    {tabKeys.length > 0 && tabAction}
                </div>
                {tabKeys.length > 0 && (
                    <KeyListToolbar
                        query={query}
                        onQueryChange={setQuery}
                        sort={sort}
                        onSortChange={setSort}
                    />
                )}
                <div className="flex flex-col gap-3">
                    {tabKeys.length > 0 && !shownKeys.length && (
                        <Surface className="p-6 text-center">
                            <p className="text-sm text-theme-text-muted">
                                No keys match “{query.trim()}”.
                            </p>
                        </Surface>
                    )}
                    {!apiKeys && <CardLoading className="h-31" count={3} />}
                    {apiKeys && !tabKeys.length && (
                        <Surface className="p-6 text-center">
                            <div className="mb-2">{tabAction}</div>
                            <p className="text-sm text-theme-text-muted">
                                {secret
                                    ? "Use secret keys for your own private server-side integrations."
                                    : "Use app keys when your users bring their own Pollinations account."}
                            </p>
                        </Surface>
                    )}
                    {shownKeys.map(renderKeyCard)}
                </div>
                <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
                    {secret ? (
                        <p className="flex items-start gap-1.5">
                            <TerminalIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                Your backends, scripts, CLIs, connected apps,
                                and devices use these keys and spend from your
                                Pollinations account. Keep them private.
                            </span>
                        </p>
                    ) : (
                        <>
                            <p className="flex items-start gap-1.5">
                                <GlobeIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                    For apps where users sign in with their own
                                    Pollinations account and spend their own
                                    balance. Connect your app with the
                                    Pollinations SDK.
                                </span>
                            </p>
                            <p className="flex items-start gap-1.5">
                                <TokensIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                    Turn on earnings to receive 20% of what
                                    users spend in your app.
                                </span>
                            </p>
                        </>
                    )}
                    {/* The same Create from a terminal, in the catalog's small
                        copy pill. */}
                    <div className="flex items-start gap-1.5">
                        <CodeIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                            <span>From your terminal:</span>
                            <div className="w-fit min-w-0 max-w-full">
                                <CopyField
                                    label="Copy CLI command"
                                    value={
                                        secret
                                            ? "polli keys create --name my-bot"
                                            : "polli keys create --name my-app --type publishable"
                                    }
                                    size="sm"
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </Section>
            <DeleteConfirmation
                app={deletingKey ? isAppKey(deletingKey) : null}
                error={deleteError}
                pending={isDeleting}
                onConfirm={handleDelete}
                onCancel={() => {
                    if (!isDeleting) {
                        setDeletingKey(null);
                        setDeleteError(null);
                    }
                }}
            />
            {rotatingKey && (
                <RotateKeyDialog
                    key={rotatingKey.id}
                    apiKey={rotatingKey}
                    onRotate={onRotate}
                    onClose={() => setRotatingKey(null)}
                />
            )}
            {editingKey && (
                <EditApiKeyDialog
                    apiKey={editingKey}
                    onUpdate={onUpdate}
                    onClose={() => setEditingKey(null)}
                />
            )}
            <ApiKeyDialog
                open={keyCreateOpen}
                onOpenChange={setKeyCreateOpen}
                onSubmit={onCreate}
            />
            <ApiKeyDialog
                open={appCreateOpen}
                onOpenChange={setAppCreateOpen}
                onSubmit={onCreate}
                simplified
            />
        </>
    );
};
