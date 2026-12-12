import {
    Alert,
    BeakerIcon,
    BotIcon,
    CardIcon,
    Chip,
    CopyButton,
    CopyStateIcon,
    currentPeriod,
    ExternalLinkIcon,
    GitHubIcon,
    GlobeIcon,
    IconButton,
    LockIcon,
    PencilIcon,
    Surface,
    TerminalIcon,
    TokensIcon,
    XIcon,
} from "@pollinations/ui";
import {
    type CommunityEndpointPrices,
    communityEndpointPriceFieldsForModality,
    communityEndpointPrices,
    communityPriceAboveLimit,
    communityPriceLimitLabel,
} from "@shared/community-endpoints.ts";
import type { ModelInfo } from "@shared/registry/model-info.ts";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { OpenWebUiLink } from "../models/open-webui-link.tsx";
import { PriceBadge, type PriceBadgeConfig } from "../models/price-badge.tsx";
import type { PriceKind } from "../models/types.ts";
import { ResourceCardHeader } from "../resource-card-header.tsx";
import { EndpointHealth } from "./endpoint-health.tsx";
import {
    type CommunityEndpoint,
    type ManagedAgent,
    openWebUiTestableModelId,
    type ProxyCommunityEndpoint,
    storedPriceToFormValue,
    VISIBILITY_LABELS,
} from "./types.ts";

type CommunityEndpointCardProps = {
    endpoint: CommunityEndpoint;
    agent?: ManagedAgent;
    health?: ModelInfo["health"];
    healthUnavailable?: boolean;
    onEdit?: () => void;
    onDelete: () => void;
};

export function CommunityEndpointCard({
    endpoint,
    agent,
    health,
    healthUnavailable,
    onEdit,
    onDelete,
}: CommunityEndpointCardProps) {
    const isPublic = endpoint.visibility === "public";
    const isAgent = endpoint.type !== "proxy";
    const filteredByReliability = isPublic && health?.listed === false;
    const hasUpstreamEndpoint =
        endpoint.type === "proxy" || endpoint.type === "endpoint_agent";
    const priceGroups =
        endpoint.type === "proxy" ? communityPriceGroups(endpoint) : [];
    const testableModelId = openWebUiTestableModelId(endpoint);

    return (
        <Surface className="transition-colors hover:bg-surface-opaque/90">
            <ResourceCardHeader
                icon={
                    isAgent ? (
                        <BotIcon className="h-4 w-4" aria-hidden="true" />
                    ) : (
                        <BeakerIcon className="h-4 w-4" aria-hidden="true" />
                    )
                }
                title={
                    testableModelId ? (
                        <OpenWebUiLink
                            modelId={testableModelId}
                            title={endpoint.title}
                        />
                    ) : (
                        endpoint.title
                    )
                }
                description={endpoint.description}
                badges={
                    <>
                        <Chip intent={isPublic ? "news" : "neutral"} size="sm">
                            {isPublic ? (
                                <GlobeIcon className="h-3 w-3" />
                            ) : (
                                <LockIcon className="h-3 w-3" />
                            )}
                            {VISIBILITY_LABELS[endpoint.visibility]}
                        </Chip>
                        {filteredByReliability && (
                            <Chip intent="danger" size="sm">
                                Hidden from listings
                            </Chip>
                        )}
                        <Link
                            data-size="footer"
                            data-tone="quiet"
                            to="/activity"
                            search={{
                                granularity: "day",
                                period: currentPeriod().period,
                                tab: "earnings",
                                models: [endpoint.modelId],
                            }}
                            className="polli-link"
                        >
                            Activity
                        </Link>
                    </>
                }
                actions={
                    <>
                        {onEdit && (
                            <IconButton
                                intent="info"
                                title={isAgent ? "Edit agent" : "Edit model"}
                                onClick={onEdit}
                            >
                                <PencilIcon className="h-4 w-4" />
                            </IconButton>
                        )}
                        <IconButton
                            intent="danger"
                            title={isAgent ? "Delete agent" : "Delete model"}
                            onClick={onDelete}
                        >
                            <XIcon className="h-4 w-4" />
                        </IconButton>
                    </>
                }
            />

            <PendingChangeNotice endpoint={endpoint} />

            {endpoint.noSuccess && (
                <Alert
                    intent={isPublic ? "warning" : "danger"}
                    className="mt-3"
                    title={
                        isPublic
                            ? `Will be made private on ${new Date(endpoint.noSuccess.unpublishAt).toLocaleDateString()}`
                            : "Made private: no successful calls"
                    }
                >
                    {isPublic
                        ? "No call to this model has succeeded for a week. One successful call keeps it public; calls refused for the caller's balance don't count."
                        : "No call to this model succeeded for two weeks. Fix your endpoint, then publish the model again."}
                </Alert>
            )}

            {endpoint.type === "proxy" && isPublic && (
                <PriceLimitNotice endpoint={endpoint} />
            )}

            {endpoint.type === "proxy" && !isPublic && (
                <p className="mt-3 px-2 text-sm text-theme-text-muted">
                    Private calls are free. Your prices, accepted balance, and
                    fallbacks are saved for when you publish.
                </p>
            )}

            {filteredByReliability && (
                <Alert
                    intent="danger"
                    className="mt-3"
                    title="Hidden from model lists"
                >
                    Recent success is {health?.success_rate?.toFixed(1)}% across{" "}
                    {health?.requests} eligible requests (last 50 within seven
                    days). The model still works by exact ID and can recover
                    automatically as successful requests arrive.
                </Alert>
            )}

            {isPublic && healthUnavailable && (
                <Alert
                    intent="warning"
                    className="mt-3"
                    title="Listing status unavailable"
                >
                    Couldn’t check whether this model appears in public lists.
                    Try again shortly.
                </Alert>
            )}

            <div className="mt-5 grid gap-2 px-2">
                <CommunityDetailRow
                    icon={<TokensIcon className="h-3.5 w-3.5" />}
                    label="Model ID"
                    value={endpoint.modelId}
                    copyLabel="Copy model id"
                />
                {agent?.type === "code_agent" && (
                    <CommunityDetailRow
                        icon={<GitHubIcon className="h-3.5 w-3.5" />}
                        label="Source"
                        value={`${agent.repository}/agent.ts @ ${agent.deployedCommitSha.slice(0, 7)}`}
                        copyLabel="Copy source"
                    />
                )}
                {hasUpstreamEndpoint && (
                    <CommunityDetailRow
                        icon={<ExternalLinkIcon className="h-3.5 w-3.5" />}
                        label="Endpoint"
                        value={
                            endpoint.type === "endpoint_agent" ||
                            endpoint.modality === "text"
                                ? endpoint.url
                                : endpoint.baseUrl
                        }
                        copyLabel="Copy endpoint"
                    />
                )}
                {hasUpstreamEndpoint && (
                    <>
                        {endpoint.type === "proxy" && (
                            <CommunityDetailRow
                                icon={<TerminalIcon className="h-3.5 w-3.5" />}
                                label="Modality"
                                value={endpoint.modality}
                            />
                        )}
                        {(endpoint.type !== "proxy" ||
                            endpoint.modality !== "video") && (
                            <CommunityDetailRow
                                icon={<TerminalIcon className="h-3.5 w-3.5" />}
                                label="Upstream model"
                                value={endpoint.upstreamModel}
                            />
                        )}
                        {endpoint.perUserRpm !== null && (
                            <CommunityDetailRow
                                icon={<TerminalIcon className="h-3.5 w-3.5" />}
                                label="Per-user limit"
                                value={`${endpoint.perUserRpm} RPM/user`}
                            />
                        )}
                    </>
                )}
                {priceGroups.map((group) => (
                    <CommunityDetailRow
                        key={group.key}
                        icon={<CardIcon className="h-3.5 w-3.5" />}
                        label={group.label}
                        value={<CommunityPriceBadges group={group} />}
                    />
                ))}
            </div>

            <EndpointHealth
                id={endpoint.id}
                proxy={endpoint.type === "proxy"}
                listing={isPublic ? health : undefined}
            />
        </Surface>
    );
}

function priceAboveLimit(
    listing: Pick<ProxyCommunityEndpoint, "modality" | "imagePricing"> &
        Partial<CommunityEndpointPrices>,
) {
    return communityPriceAboveLimit({
        ...listing,
        prices: communityEndpointPrices(listing),
    });
}

// Gen serves a public model priced above a cap only to its owner, until a
// price within the caps takes effect.
function PriceLimitNotice({ endpoint }: { endpoint: ProxyCommunityEndpoint }) {
    const pending = endpoint.pending;
    const current = priceAboveLimit(endpoint);
    const upcoming = pending
        ? priceAboveLimit({
              ...endpoint,
              ...pending,
              imagePricing: pending.imagePricing ?? endpoint.imagePricing,
          })
        : current;
    if (!current && !upcoming) return null;
    return (
        <Alert
            intent="danger"
            className="mt-3"
            title={
                current
                    ? "Only you can call this model"
                    : "Only you will be able to call this model"
            }
        >
            {upcoming
                ? `${upcoming.label} costs more than the ${communityPriceLimitLabel(upcoming)} limit for community models. Lower it to offer the model to others; your other settings are kept.`
                : `Your lower price opens it to others again on ${new Date(pending?.effectiveAt ?? "").toLocaleString()}.`}
        </Alert>
    );
}

function PendingChangeNotice({ endpoint }: { endpoint: CommunityEndpoint }) {
    const pending = endpoint.pending;
    if (!pending) return null;

    const visibility = pending.visibility ?? endpoint.visibility;
    const pendingProxy =
        endpoint.type === "proxy"
            ? ({
                  ...endpoint,
                  ...pending,
                  visibility,
                  paidOnly: pending.paidOnly ?? endpoint.paidOnly,
                  imagePricing: pending.imagePricing ?? endpoint.imagePricing,
              } satisfies ProxyCommunityEndpoint)
            : null;
    const priceGroups = pendingProxy ? communityPriceGroups(pendingProxy) : [];

    return (
        <Alert intent="info" className="mt-3" title="Changes queued">
            <div className="flex flex-col gap-1 text-sm">
                <span>
                    Effective {new Date(pending.effectiveAt).toLocaleString()}
                </span>
                <span>
                    Visibility: {VISIBILITY_LABELS[visibility]}
                    {pendingProxy &&
                        ` · ${pendingProxy.paidOnly ? "Uses paid balance only" : "Uses Quest or paid balance"}`}
                </span>
                {pendingProxy && (
                    <span className="flex flex-wrap items-center gap-1.5">
                        <span>Pricing:</span>
                        {priceGroups.length > 0 ? (
                            priceGroups.map((group) => (
                                <span
                                    key={group.key}
                                    className="inline-flex items-center gap-1"
                                >
                                    {group.label}
                                    <CommunityPriceBadges group={group} />
                                </span>
                            ))
                        ) : (
                            <span>Free</span>
                        )}
                    </span>
                )}
            </div>
        </Alert>
    );
}

type CommunityDetailRowProps = {
    icon: ReactNode;
    label: string;
    value: ReactNode;
    copyLabel?: string;
};

function CommunityDetailRow({
    icon,
    label,
    value,
    copyLabel,
}: CommunityDetailRowProps) {
    const copyValue = typeof value === "string" ? value : null;

    return (
        <div className="grid min-w-0 gap-1 text-xs text-theme-text-muted sm:grid-cols-[8.5rem_minmax(0,1fr)] sm:items-center">
            <span className="inline-flex items-center gap-1.5 font-medium text-theme-text-muted">
                <span className="text-theme-text-muted">{icon}</span>
                {label}
            </span>
            <span className="flex min-w-0 items-center gap-1.5">
                {typeof value === "string" ? (
                    <span className="min-w-0 truncate font-mono text-theme-text-strong">
                        {value}
                    </span>
                ) : (
                    value
                )}
                {copyLabel && copyValue && (
                    <CopyButton
                        value={copyValue}
                        aria-label={copyLabel}
                        className="inline-flex shrink-0 items-center justify-center rounded-md p-1 text-theme-text-muted transition-colors hover:bg-theme-fill-wash hover:text-theme-text-strong"
                    >
                        {(copied: boolean) => (
                            <CopyStateIcon
                                copied={copied}
                                className="h-3.5 w-3.5"
                            />
                        )}
                    </CopyButton>
                )}
            </span>
        </div>
    );
}

function CommunityPriceBadges({ group }: { group: CommunityPriceGroup }) {
    return (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
            {group.badges.map(({ badge }) => (
                <PriceBadge
                    key={`${group.key}-${badge.kind}-${badge.price}`}
                    {...badge}
                />
            ))}
        </span>
    );
}

type CommunityPriceGroup = {
    key: "input" | "output";
    label: string;
    badges: CommunityPriceBadge[];
};

type CommunityPriceBadge = {
    badge: PriceBadgeConfig;
};

function communityPriceGroups(
    endpoint: ProxyCommunityEndpoint,
): CommunityPriceGroup[] {
    const groups: Record<CommunityPriceGroup["key"], CommunityPriceBadge[]> = {
        input: [],
        output: [],
    };

    for (const field of communityEndpointPriceFieldsForModality(
        endpoint.modality,
        endpoint.imagePricing,
    )) {
        const price = endpoint[field.key];
        if (price <= 0) continue;
        const groupKey = communityPriceGroupKey(field.usageType);
        if (!groupKey) continue;
        const kind = communityPriceKind(field.usageType);
        groups[groupKey].push({
            badge: {
                price: storedPriceToFormValue(price, field.priceUnit),
                kind,
                subKinds: [kind],
                unit:
                    field.priceUnit === "million"
                        ? "token"
                        : field.priceUnit === "second" ||
                            field.priceUnit === "video_second"
                          ? "second"
                          : "request",
            },
        });
    }

    const priceGroups: CommunityPriceGroup[] = [
        { key: "input", label: "Input price", badges: groups.input },
        { key: "output", label: "Output price", badges: groups.output },
    ];

    return priceGroups.filter((group) => group.badges.length > 0);
}

function communityPriceGroupKey(
    usageType: string,
): CommunityPriceGroup["key"] | null {
    if (usageType.startsWith("prompt")) return "input";
    if (usageType.startsWith("completion")) return "output";
    return null;
}

function communityPriceKind(usageType: string): PriceKind {
    if (usageType === "promptCachedTokens") return "cached";
    if (usageType === "promptCacheWriteTokens") return "cacheWrite";
    if (usageType === "completionReasoningTokens") return "reasoning";
    if (usageType === "promptAudioTokens") return "audioIn";
    if (usageType === "completionAudioTokens") return "audioOut";
    if (usageType.includes("Image")) return "image";
    if (usageType.includes("Video")) return "video";
    return "text";
}
