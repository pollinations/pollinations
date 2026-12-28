import {
    Button,
    Chip,
    ExternalLinkIcon,
    InlineLink,
    KeyIcon,
    McpIcon,
    matchesSearch,
    NoMatches,
    WalletIcon,
} from "@pollinations/ui";
import {
    getMcpPricingInfo,
    MCP_SERVERS,
    type McpServerDefinition,
} from "@shared/registry/mcp.ts";
import type { FC } from "react";
import { config } from "../../config.ts";
import { CatalogCard } from "../catalog-card.tsx";
import { type ApiModelInfo, getCatalogModelId } from "./model-catalog.ts";
import { BalanceAccessChip } from "./model-status-chips.tsx";
import { UsagePriceRows } from "./price-badge.tsx";

// Opens Claude's "add custom connector" dialog with these values filled in.
function addToClaudeUrl(server: McpServerDefinition): string {
    const params = new URLSearchParams({
        modal: "add-custom-connector",
        connectorName: server.name,
        connectorUrl: `${config.genBaseUrl}/mcp/${server.id}`,
    });
    return `https://claude.ai/customize/connectors?${params}`;
}

const byModel = "The selected model determines which balance you can use.";

const McpBalance: FC<{
    server: McpServerDefinition;
    models: readonly ApiModelInfo[];
}> = ({ server, models }) => {
    const { pricing } = server;
    if (pricing.basis === "model") {
        const defaultModel = models.find(
            (model) => getCatalogModelId(model) === pricing.defaultModel,
        );
        // Until the catalog lists the default model, its balance rule is
        // unknown: show nothing rather than a guess.
        if (pricing.defaultModel && !defaultModel) return null;
        return defaultModel?.paid_only ? (
            <BalanceAccessChip
                access="paid"
                explanation="Jev requires paid credit. Other decision models follow their own balance rules."
            />
        ) : (
            <span className="flex items-center gap-1.5 text-xs text-theme-text-muted">
                <BalanceAccessChip access="quest" explanation={byModel} />
                or
                <BalanceAccessChip access="paid" explanation={byModel} />
            </span>
        );
    }

    // The customer price, after the server's multiplier (Repo's is 0).
    const usesPollen =
        pricing.basis === "sandbox" ||
        getMcpPricingInfo(server).rates.some(({ price }) => Number(price) > 0);
    return <BalanceAccessChip access={usesPollen ? "quest" : "free"} />;
};

export const McpServerList: FC<{
    query: string;
    onClear: () => void;
    models: readonly ApiModelInfo[];
}> = ({ query, onClear, models }) => {
    const servers = MCP_SERVERS.filter((server: McpServerDefinition) => {
        const pricing = getMcpPricingInfo(server);
        return matchesSearch(query, [
            server.id,
            server.name,
            server.description,
            server.catalogDescription,
            pricing.description,
            ...pricing.rates.map(({ label }) => label),
        ]);
    });

    if (servers.length === 0) {
        return (
            <NoMatches things="MCP servers" query={query} onClear={onClear} />
        );
    }

    return (
        <div className="flex flex-col gap-4">
            <div className="@container flex flex-col gap-3 [--catalog-price-width:18rem]">
                {servers.map((server: McpServerDefinition) => {
                    const pricing = getMcpPricingInfo(server);
                    return (
                        <CatalogCard
                            key={server.id}
                            logo={
                                <McpIcon className="h-8 w-8 shrink-0 text-ink-900 opacity-55" />
                            }
                            price={
                                // As wide as beside the text when the card
                                // stacks, so prices stay near their labels.
                                <div className="grid w-full max-w-(--catalog-price-width) grid-cols-[4.5rem_minmax(0,1fr)_2.5rem] gap-x-1">
                                    <div className="col-span-full grid grid-cols-subgrid items-center py-0.5">
                                        <span className="flex items-center gap-1.5 text-xs text-theme-text-muted">
                                            <WalletIcon className="h-3.5 w-3.5 shrink-0" />
                                            Balance
                                        </span>
                                        <div className="flex justify-end pr-2">
                                            <McpBalance
                                                server={server}
                                                models={models}
                                            />
                                        </div>
                                    </div>
                                    <UsagePriceRows
                                        adjustments={pricing.rates}
                                        align="left"
                                    />
                                    {server.pricing.basis && (
                                        <p className="col-span-full mt-1 text-xs leading-snug text-theme-text-muted">
                                            {pricing.description}
                                        </p>
                                    )}
                                </div>
                            }
                            copy={{
                                value: `${config.genBaseUrl}/mcp/${server.id}`,
                                label: `Copy ${server.name} MCP endpoint`,
                            }}
                            status={
                                server.id === "pollinations" && (
                                    <Button
                                        as="a"
                                        href={addToClaudeUrl(server)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        intent="neutral"
                                        size="sm"
                                        className="shrink-0"
                                        aria-label="Add to Claude (opens in a new tab)"
                                    >
                                        Add to Claude
                                        <ExternalLinkIcon className="ml-1.5 h-3.5 w-3.5 shrink-0" />
                                    </Button>
                                )
                            }
                            title={
                                <span className="flex flex-wrap items-center gap-2 font-medium leading-tight text-theme-text-strong">
                                    {server.name} MCP
                                    {server.alpha && (
                                        <Chip intent="alpha" size="sm">
                                            Alpha
                                        </Chip>
                                    )}
                                </span>
                            }
                        >
                            <p className="text-sm text-theme-text-muted">
                                {server.catalogDescription ??
                                    server.description}
                            </p>
                            {(server.hasGuide || server.accountPath) && (
                                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                                    {server.hasGuide && (
                                        <InlineLink
                                            href={`${config.genBaseUrl}/docs/llm.txt?section=mcp#:~:text=${encodeURIComponent(`${server.name} MCP`)}`}
                                            aria-label={`Tool guide for ${server.name} MCP`}
                                            className="whitespace-nowrap"
                                        >
                                            Tool guide
                                        </InlineLink>
                                    )}
                                    {server.accountPath && (
                                        <InlineLink
                                            href={`${config.baseUrl}${server.accountPath}`}
                                        >
                                            Connect apps
                                        </InlineLink>
                                    )}
                                </div>
                            )}
                        </CatalogCard>
                    );
                })}
            </div>
            <p className="flex items-start gap-1.5 px-1 text-[13px] leading-snug text-theme-text-muted">
                <KeyIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                    Connect with your Pollinations API key, or sign in from
                    Claude. Calls use your own credits.
                </span>
            </p>
        </div>
    );
};
