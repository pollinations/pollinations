import {
    AccountIcon,
    Alert,
    BeakerIcon,
    BotIcon,
    Button,
    Field,
    GlobeIcon,
    ImageIcon,
    InfoTip,
    InlineLink,
    Input,
    Section,
    Surface,
    TabButton,
} from "@pollinations/ui";
import {
    COMMUNITY_PROVIDER_NAME_MAX_LENGTH,
    COMMUNITY_PROVIDER_URL_MAX_LENGTH,
} from "@shared/community-endpoints.ts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
    type FormEvent,
    type ReactElement,
    type ReactNode,
    useCallback,
    useEffect,
    useState,
} from "react";
import { accountClient } from "../../api.ts";
import { resourceActionError } from "../../lib/resource-action-error.ts";
import { CopyDocs } from "../copy-docs.tsx";
import { CardLoading, LoadError } from "../layout/dashboard-loading.tsx";
import type { ApiModelInfo } from "../models/model-catalog.ts";
import { Footnotes } from "../pollen/pollen-balance.tsx";
import { AgentDeleteConfirmation } from "./agent-delete-confirmation.tsx";
import { AgentDialog } from "./agent-dialog.tsx";
import { CommunityEndpointCard } from "./community-endpoint-card.tsx";
import { CommunityEndpointDeleteConfirmation } from "./community-endpoint-delete-confirmation.tsx";
import { CommunityEndpointDialog } from "./community-endpoint-dialog.tsx";
import {
    type AgentFormState,
    type CommunityEndpoint,
    type CommunityProviderProfile,
    type EditableEndpoint,
    type EndpointPayload,
    type FallbackModelOption,
    type ManagedAgent,
    readError,
    toAgentPayload,
    toAgentUpdatePayload,
} from "./types.ts";

type CommunityEndpointsProps = {
    onChange?: () => void | Promise<void>;
    // Allowlisted owners can make models public (set prices, list in /models).
    // Everyone else can only create and edit private, owner-only models.
    // null: the publisher profile didn't load.
    /** Undefined while the profile loads, null when it failed. */
    canPublish: boolean | null | undefined;
    onProfileRetry: () => unknown;
    // Public community models offered as fallback targets in the dialog.
    fallbackOptions: FallbackModelOption[];
    healthByModelId: Record<string, ApiModelInfo["health"]> | null;
    // The Apps tab: your catalog listings and their Submit button, which the
    // route loads.
    appsTab: { action: ReactNode; content: ReactNode };
};

const PUBLISHER_ACCESS_REQUEST_URL =
    "https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml";

function ProviderProfileField({
    icon,
    label,
    help,
    children,
}: {
    icon: ReactElement;
    label: string;
    help: string;
    children: ReactElement;
}) {
    return (
        <Field.Root className="grid gap-2 sm:grid-cols-[15rem_minmax(0,1fr)] sm:items-center">
            <span className="inline-flex items-center gap-2">
                <span
                    aria-hidden="true"
                    className="flex h-5 w-5 shrink-0 items-center justify-center text-theme-text-strong [&>svg]:h-4 [&>svg]:w-4"
                >
                    {icon}
                </span>
                <span className="inline-flex items-center">
                    <Field.Label className="text-sm font-semibold leading-5 text-theme-text-strong">
                        {label}
                    </Field.Label>
                    <InfoTip text={help} label={`${label} information`} />
                </span>
            </span>
            <Field.Input asChild>{children}</Field.Input>
        </Field.Root>
    );
}

const LISTING_TABS = [
    { value: "agents", label: "Agents" },
    { value: "models", label: "Models" },
    { value: "apps", label: "Apps" },
] as const;

export function CommunityEndpoints({
    onChange,
    canPublish: publishAccess,
    onProfileRetry,
    fallbackOptions,
    healthByModelId,
    appsTab,
}: CommunityEndpointsProps) {
    const canPublish = publishAccess === true;
    // No profile, no listings: they wait for it, while the Apps tab works.
    const profileFailed = publishAccess === null;
    // The tab lives in the address, so /my-apps can open the Apps tab.
    const listingTab =
        useSearch({ from: "/_dashboard/my-models" }).tab ?? "agents";
    const navigate = useNavigate({ from: "/my-models" });
    const [endpoints, setEndpoints] = useState<CommunityEndpoint[]>([]);
    const [agents, setAgents] = useState<ManagedAgent[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [hasLoaded, setHasLoaded] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [providerName, setProviderName] = useState("");
    const [providerUrl, setProviderUrl] = useState("");
    const [providerIconUrl, setProviderIconUrl] = useState("");
    const [savedProvider, setSavedProvider] =
        useState<CommunityProviderProfile>({
            name: null,
            url: null,
            iconUrl: null,
        });
    const [isSavingProvider, setIsSavingProvider] = useState(false);
    const providerIsSaved =
        providerName === (savedProvider.name ?? "") &&
        providerUrl === (savedProvider.url ?? "") &&
        providerIconUrl === (savedProvider.iconUrl ?? "");
    const [createOpen, setCreateOpen] = useState(false);
    const [editing, setEditing] = useState<EditableEndpoint | null>(null);
    const [deleting, setDeleting] = useState<CommunityEndpoint | null>(null);
    const [agentCreateOpen, setAgentCreateOpen] = useState(false);
    const [editingAgent, setEditingAgent] = useState<ManagedAgent | null>(null);
    const [deletingAgent, setDeletingAgent] = useState<ManagedAgent | null>(
        null,
    );
    const [isDeleting, setIsDeleting] = useState(false);

    const loadEndpoints = useCallback(async (): Promise<void> => {
        setError(null);
        try {
            const [endpointResponse, agentResponse] = await Promise.all([
                accountClient["my-models"].$get(),
                accountClient.agents.$get(),
            ]);
            if (!endpointResponse.ok || !agentResponse.ok) {
                setError(
                    await readError(
                        endpointResponse.ok ? agentResponse : endpointResponse,
                    ),
                );
                return;
            }
            const endpointBody = (await endpointResponse.json()) as {
                data: CommunityEndpoint[];
                provider: CommunityProviderProfile;
            };
            const agentBody = (await agentResponse.json()) as {
                data: ManagedAgent[];
            };
            setEndpoints(endpointBody.data);
            setAgents(agentBody.data);
            setProviderName(endpointBody.provider.name ?? "");
            setProviderUrl(endpointBody.provider.url ?? "");
            setProviderIconUrl(endpointBody.provider.iconUrl ?? "");
            setSavedProvider(endpointBody.provider);
            setHasLoaded(true);
        } catch {
            setError("Couldn’t load models and agents.");
        } finally {
            setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!profileFailed) void loadEndpoints();
    }, [loadEndpoints, profileFailed]);

    async function handleCreateAgent(form: AgentFormState): Promise<void> {
        const response = await accountClient.agents.$post({
            json: toAgentPayload(form),
        });
        if (!response.ok) throw new Error(await readError(response));
        await loadEndpoints();
        await onChange?.();
    }

    async function handleUpdateAgent(form: AgentFormState): Promise<void> {
        if (!editingAgent) return;
        const response = await accountClient.agents[":id"].$patch({
            param: { id: editingAgent.id },
            json: toAgentUpdatePayload(form),
        });
        if (!response.ok) throw new Error(await readError(response));
        await loadEndpoints();
        await onChange?.();
    }

    // Removed here, not reloaded: a reload would reset unsaved publisher edits,
    // and a slow one could bring a deleted listing back.
    function finishDelete(id: string): void {
        setEndpoints((current) => current.filter((item) => item.id !== id));
        void onChange?.();
    }

    async function handleDeleteAgent(): Promise<void> {
        if (!deletingAgent) return;
        const target = deletingAgent;
        setIsDeleting(true);
        setError(null);
        try {
            const response = await accountClient.agents[":id"].$delete({
                param: { id: target.id },
            });
            if (!response.ok) throw new Error(await readError(response));
            finishDelete(target.id);
        } catch (thrown) {
            setError(resourceActionError("delete", "the agent", thrown));
        } finally {
            setIsDeleting(false);
            setDeletingAgent(null);
        }
    }

    async function handleSyncAgent(): Promise<string> {
        if (!editingAgent) throw new Error("No agent selected");
        const response = await accountClient.agents[":id"].sync.$post({
            param: { id: editingAgent.id },
        });
        if (!response.ok) throw new Error(await readError(response));
        const { deployedCommitSha } = await response.json();
        await loadEndpoints();
        await onChange?.();
        return deployedCommitSha;
    }

    async function handleCreate(
        payload: EndpointPayload,
        bearerToken: string,
    ): Promise<void> {
        const response = await accountClient["my-models"].$post({
            json: { ...payload, bearerToken },
        });
        if (!response.ok) throw new Error(await readError(response));
        await loadEndpoints();
        await onChange?.();
    }

    async function handleUpdate(
        payload: EndpointPayload,
        bearerToken: string,
    ): Promise<void> {
        if (!editing) return;
        const { modality: _modality, ...proxyUpdate } = payload;
        const update =
            editing.type === "endpoint_agent" && payload.modality === "text"
                ? {
                      name: payload.name,
                      title: payload.title,
                      description: payload.description,
                      visibility: payload.visibility,
                      api: payload.api,
                      url: payload.url,
                      upstreamModel: payload.upstreamModel,
                      perUserRpm: payload.perUserRpm,
                  }
                : bearerToken
                  ? { ...proxyUpdate, bearerToken }
                  : proxyUpdate;
        const response = await accountClient["my-models"][":id"].update.$post({
            param: { id: editing.id },
            json: update,
        });
        if (!response.ok) throw new Error(await readError(response));
        await loadEndpoints();
        await onChange?.();
    }

    async function handleDelete(): Promise<void> {
        if (!deleting) return;
        const target = deleting;
        setIsDeleting(true);
        setError(null);
        try {
            const response = await accountClient["my-models"][":id"].$delete({
                param: { id: target.id },
            });
            if (!response.ok) throw new Error(await readError(response));
            finishDelete(target.id);
        } catch (thrown) {
            setError(
                resourceActionError(
                    "delete",
                    target.type === "proxy" ? "the model" : "the agent",
                    thrown,
                ),
            );
        } finally {
            setIsDeleting(false);
            setDeleting(null);
        }
    }

    async function handleProviderSubmit(
        event: FormEvent<HTMLFormElement>,
    ): Promise<void> {
        event.preventDefault();
        setIsSavingProvider(true);
        setError(null);
        try {
            const response = await accountClient["my-models"].provider.$post({
                json: {
                    name: providerName,
                    url: providerUrl,
                    iconUrl: providerIconUrl.trim() || null,
                },
            });
            if (!response.ok) throw new Error(await readError(response));
            const profile = (await response.json()) as CommunityProviderProfile;
            setProviderName(profile.name ?? "");
            setProviderUrl(profile.url ?? "");
            setProviderIconUrl(profile.iconUrl ?? "");
            setSavedProvider(profile);
            await onChange?.();
        } catch (thrown) {
            setError(resourceActionError("save", "publisher info", thrown));
        } finally {
            setIsSavingProvider(false);
        }
    }

    function resetProviderChanges(): void {
        setProviderName(savedProvider.name ?? "");
        setProviderUrl(savedProvider.url ?? "");
        setProviderIconUrl(savedProvider.iconUrl ?? "");
        setError(null);
    }

    const publisherAccessRequestLink = (
        <InlineLink href={PUBLISHER_ACCESS_REQUEST_URL}>
            publisher access request
        </InlineLink>
    );

    // How a private listing goes public: on your own, or after access.
    const goPublic = canPublish ? (
        "Make one public to list it for everyone."
    ) : (
        <>To list one for everyone, send a {publisherAccessRequestLink}.</>
    );

    const modelEndpoints: CommunityEndpoint[] = [];
    const agentEndpoints: CommunityEndpoint[] = [];
    for (const endpoint of endpoints) {
        if (endpoint.type === "proxy") {
            modelEndpoints.push(endpoint);
        } else {
            agentEndpoints.push(endpoint);
        }
    }
    const agentById = new Map(agents.map((agent) => [agent.id, agent]));

    function renderEndpointCard(endpoint: CommunityEndpoint) {
        const agent =
            endpoint.type === "prompt_agent" || endpoint.type === "code_agent"
                ? agentById.get(endpoint.id)
                : undefined;
        return (
            <CommunityEndpointCard
                key={endpoint.id}
                endpoint={endpoint}
                agent={agent}
                health={healthByModelId?.[endpoint.modelId]}
                healthUnavailable={healthByModelId === null}
                onEdit={
                    agent
                        ? () =>
                              setEditingAgent({
                                  ...agent,
                                  visibility: endpoint.visibility,
                              })
                        : endpoint.type === "proxy" ||
                            endpoint.type === "endpoint_agent"
                          ? () => setEditing(endpoint)
                          : undefined
                }
                onDelete={() => {
                    if (agent) setDeletingAgent(agent);
                    else setDeleting(endpoint);
                }}
            />
        );
    }

    const agentAction = (
        <Button
            intent="commit"
            type="button"
            icon={<BotIcon />}
            aria-haspopup="dialog"
            onClick={() => setAgentCreateOpen(true)}
        >
            Create
        </Button>
    );
    const modelAction = (
        <Button
            intent="commit"
            type="button"
            icon={<BeakerIcon />}
            aria-haspopup="dialog"
            onClick={() => setCreateOpen(true)}
        >
            Create
        </Button>
    );

    // Agents and models wait for their own requests inside the card, so the
    // tabs, and the Apps tab with its own data, stay usable meanwhile.
    const loading = isLoading || publishAccess === undefined;
    const endpointsPending =
        loading || profileFailed || (!!error && !hasLoaded);
    // The open tab's listings and Create; Agents and Models differ only in
    // these and their two lines of text.
    const agentsTab = listingTab === "agents";
    const tabEndpoints = agentsTab ? agentEndpoints : modelEndpoints;
    const tabAction = agentsTab ? agentAction : modelAction;

    return (
        <>
            {error && hasLoaded && listingTab !== "apps" && (
                <Alert intent="danger">{error}</Alert>
            )}
            {/* One card: agents, models and apps behind tab buttons, then the
                tab's note. The open tab's Create sits on the tab row. */}
            <Section
                title="My listings"
                id="listings"
                action={
                    <CopyDocs
                        section={
                            listingTab === "apps"
                                ? "byop"
                                : agentsTab
                                  ? "publish-an-agent"
                                  : "publish-a-model"
                        }
                    />
                }
            >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap gap-1.5">
                        {LISTING_TABS.map(({ value, label }) => (
                            <TabButton
                                key={value}
                                active={listingTab === value}
                                onClick={() =>
                                    void navigate({
                                        search: {
                                            tab:
                                                value === "agents"
                                                    ? undefined
                                                    : value,
                                        },
                                    })
                                }
                                ariaLabel={label}
                            >
                                {label}
                            </TabButton>
                        ))}
                    </div>
                    {listingTab === "apps"
                        ? appsTab.action
                        : endpointsPending
                          ? null
                          : tabEndpoints.length > 0 && tabAction}
                </div>
                {listingTab === "apps" ? (
                    appsTab.content
                ) : profileFailed ? (
                    <LoadError
                        onRetry={onProfileRetry}
                        paths={["/account/profile"]}
                    >
                        Couldn’t load publisher details.
                    </LoadError>
                ) : loading ? (
                    <CardLoading className="h-40" />
                ) : endpointsPending ? (
                    <LoadError
                        onRetry={() => {
                            setIsLoading(true);
                            void loadEndpoints();
                        }}
                        paths={["/account/my-models", "/account/agents"]}
                    >
                        {error ?? ""}
                    </LoadError>
                ) : (
                    <>
                        <div className="flex flex-col gap-3">
                            {tabEndpoints.length === 0 ? (
                                <Surface className="p-6 text-center">
                                    <div className="mb-2">{tabAction}</div>
                                    <p className="text-sm text-theme-text-muted">
                                        {agentsTab
                                            ? "Build one from a prompt and a model, or deploy agent.ts from GitHub."
                                            : "Register your OpenAI-compatible endpoint."}
                                    </p>
                                </Surface>
                            ) : (
                                tabEndpoints.map(renderEndpointCard)
                            )}
                        </div>
                        {/* One line per tab: who can use what you make. */}
                        <p className="flex items-start gap-1.5 px-1 text-[13px] leading-snug text-theme-text-muted">
                            <GlobeIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                                {agentsTab
                                    ? "Agents start private, for your own use. "
                                    : "Models start private: only you can call them, with your key. "}
                                {goPublic}
                            </span>
                        </p>
                    </>
                )}
            </Section>

            {/* One publisher for all your public agents and models, so it
                sits in its own card rather than inside a listings tab; apps
                don't use it, so the Apps tab hides it. */}
            {/* Its fields load with your agents and models; empty ones
                would save over the real details. */}
            {canPublish && listingTab !== "apps" && !endpointsPending && (
                <Section title="Publisher" id="publisher">
                    <form
                        className="flex flex-col gap-3"
                        onSubmit={(event) => void handleProviderSubmit(event)}
                    >
                        <Surface className="flex flex-col gap-4">
                            <div className="space-y-3">
                                <ProviderProfileField
                                    icon={<AccountIcon />}
                                    label="Publisher name"
                                    help="Shown as the publisher on all your public agents and models."
                                >
                                    <Input
                                        name="community-provider-name"
                                        value={providerName}
                                        placeholder="Your service"
                                        autoComplete="organization"
                                        className="w-full min-w-0"
                                        required={Boolean(providerUrl.trim())}
                                        maxLength={
                                            COMMUNITY_PROVIDER_NAME_MAX_LENGTH
                                        }
                                        onChange={(event) =>
                                            setProviderName(event.target.value)
                                        }
                                    />
                                </ProviderProfileField>
                                <ProviderProfileField
                                    icon={<GlobeIcon />}
                                    label="Website or privacy policy"
                                    help="Shown with your public agents and models. Use one HTTPS link to your website or privacy policy; set it together with Publisher name."
                                >
                                    <Input
                                        type="url"
                                        name="community-provider-url"
                                        value={providerUrl}
                                        placeholder="https://example.com"
                                        autoComplete="url"
                                        className="w-full min-w-0"
                                        required={Boolean(providerName.trim())}
                                        maxLength={
                                            COMMUNITY_PROVIDER_URL_MAX_LENGTH
                                        }
                                        onChange={(event) =>
                                            setProviderUrl(event.target.value)
                                        }
                                    />
                                </ProviderProfileField>
                                <ProviderProfileField
                                    icon={<ImageIcon />}
                                    label="Brand icon URL"
                                    help="Upload an SVG with polli upload icon.svg or POST to https://media.pollinations.ai/upload. Paste the returned URL."
                                >
                                    <Input
                                        type="url"
                                        name="community-provider-icon-url"
                                        value={providerIconUrl}
                                        placeholder="https://media.pollinations.ai/…"
                                        autoComplete="url"
                                        className="w-full min-w-0"
                                        onChange={(event) =>
                                            setProviderIconUrl(
                                                event.target.value,
                                            )
                                        }
                                    />
                                </ProviderProfileField>
                            </div>
                            {!providerIsSaved && (
                                <div className="flex items-center gap-3">
                                    <Button
                                        type="button"
                                        intent="neutral"
                                        disabled={isSavingProvider}
                                        onClick={resetProviderChanges}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        type="submit"
                                        intent="commit"
                                        loading={isSavingProvider}
                                    >
                                        {isSavingProvider ? "Saving…" : "Save"}
                                    </Button>
                                </div>
                            )}
                        </Surface>
                        <Footnotes>
                            <p className="flex items-start gap-1.5">
                                <AccountIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>
                                    Shown on all your public agents and models.
                                </span>
                            </p>
                        </Footnotes>
                    </form>
                </Section>
            )}

            {editing && (
                <CommunityEndpointDialog
                    key={editing.id}
                    endpoint={editing}
                    open
                    onOpenChange={(open) => !open && setEditing(null)}
                    onSubmit={handleUpdate}
                    canPublish={canPublish}
                    fallbackOptions={fallbackOptions}
                />
            )}

            <CommunityEndpointDeleteConfirmation
                endpoint={deleting}
                loading={isDeleting}
                onConfirm={() => void handleDelete()}
                onCancel={() => setDeleting(null)}
            />
            <AgentDialog
                key={editingAgent?.id ?? "agent-edit-closed"}
                agent={editingAgent ?? undefined}
                canPublish={canPublish}
                open={!!editingAgent}
                onOpenChange={(open) => !open && setEditingAgent(null)}
                onSubmit={handleUpdateAgent}
                onSync={handleSyncAgent}
            />

            <AgentDeleteConfirmation
                agent={deletingAgent}
                loading={isDeleting}
                onConfirm={() => void handleDeleteAgent()}
                onCancel={() => setDeletingAgent(null)}
            />

            <AgentDialog
                open={agentCreateOpen}
                onOpenChange={setAgentCreateOpen}
                onSubmit={handleCreateAgent}
                canPublish={canPublish}
            />
            <CommunityEndpointDialog
                open={createOpen}
                onOpenChange={setCreateOpen}
                onSubmit={handleCreate}
                canPublish={canPublish}
                fallbackOptions={fallbackOptions}
            />
        </>
    );
}
