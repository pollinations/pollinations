import {
    Button,
    Chip,
    ClockIcon,
    CloudUploadIcon,
    ExternalLinkIcon,
    formatCount,
    InlineLink,
    ShieldCheckIcon,
    Tooltip,
} from "@pollinations/ui";
import {
    getCommunityModelIcon,
    getModelBrandLogoPath,
    ModelBrandIcon,
} from "@pollinations/ui/gen";
import { isNewModel } from "@shared/model-recency.ts";
import { PUBLIC_URLS } from "@shared/public-urls.ts";
import { freeModelAccess } from "@shared/registry/free-model-limits.ts";
import { GUARDRAILS_MODEL } from "@shared/registry/safety-pricing.ts";
import { Link } from "@tanstack/react-router";
import { type FC, Fragment } from "react";
import { safetyNames } from "../../lib/safety-options.ts";
import { CatalogCard } from "../catalog-card.tsx";
import { calculatePerPollen } from "./calculations.ts";
import { formatModelDuration } from "./formatters.ts";
import { isModerationModel } from "./model-catalog.ts";
import { ModelDescription } from "./model-description.tsx";
import { CAPABILITY_ICON, ContextIcon, MODALITY_ICON } from "./model-icons.tsx";
import {
    getModelCapabilities,
    getModelCapabilityLabel,
    getModelDescriptionWithoutName,
    getModelDisplayName,
    getModelInputModalities,
    getModelModalityLabel,
    hasPollinationsTools,
    isAlpha,
    isPaidOnly,
} from "./model-info.ts";
import {
    BalanceAccessChip,
    ModelHealthIndicator,
    ModelRateValue,
    ModelStatusChips,
    PerUserRateLimit,
} from "./model-status-chips.tsx";
import { isOpenWebUiChattable, openWebUiChatUrl } from "./open-webui-link.tsx";
import {
    LedgerPriceValue,
    ModelPricingLedger,
    useModelPricingSelection,
} from "./price-badge.tsx";
import type { ModelPrice } from "./types.ts";

// One of the model's facts on the capabilities line: an icon and a value, its
// meaning on hover like the icons beside it.
const ModelFact: FC<{
    Icon: FC<{ className?: string }>;
    value: string;
    label: string;
}> = ({ Icon, value, label }) => (
    <Tooltip content={label} ariaLabel={label} tapEnabled displayContents>
        <span className="inline-flex items-center gap-1">
            <Icon className="h-4 w-4" />
            <span className="text-sm font-semibold leading-none tabular-nums text-theme-text-strong">
                {value}
            </span>
        </span>
    </Tooltip>
);

type ModelRowProps = {
    model: ModelPrice;
};

export const PerPollenEstimate: FC<{
    model: ModelPrice;
    ledger?: boolean;
}> = ({ model, ledger = false }) => {
    const value = calculatePerPollen(model);
    const isFree = value === "∞";
    const isUnavailable = value === "—";
    const requestLabel = value === "1" ? "request" : "requests";
    const tooltipLabel = isFree
        ? freeModelAccess(isPaidOnly(model))
        : isUnavailable
          ? "The estimate needs 3 successful paid requests and 2 distinct successful callers in the last 7 days."
          : `About ${value} ${requestLabel} per $1. Estimated from the median price of successful paid requests over the last 7 days.`;
    const tooltip = isFree ? (
        tooltipLabel
    ) : isUnavailable ? (
        <span>
            <strong className="font-semibold text-theme-text-strong">
                Awaiting pricing data
            </strong>
            . The estimate needs 3 successful paid requests and 2 distinct
            successful callers in the last 7 days.
        </span>
    ) : (
        <span className="flex flex-col gap-0.5">
            <strong className="font-semibold text-theme-text-strong">
                About {value} {requestLabel} per $1
            </strong>
            <span className="text-theme-text-muted">
                Estimated from the median price of successful paid requests over
                the last 7 days.
            </span>
        </span>
    );

    return (
        <Tooltip
            triggerAs="span"
            content={tooltip}
            ariaLabel={tooltipLabel}
            tapEnabled
            displayContents
        >
            {ledger ? (
                <LedgerPriceValue
                    value={value}
                    prefix={!isFree && !isUnavailable ? "≈" : undefined}
                />
            ) : (
                <ModelRateValue value={value} unit="req /$1" />
            )}
        </Tooltip>
    );
};

const GUARDRAILS_BALANCE =
    "With safe: Quest balance first, then paid; paid only with a paid-only model. Called directly: paid only.";

/** Where to try a model: a chat for chat models, Play for the media ones;
 * nowhere for 3D, embedding, realtime and moderation-only models. */
function modelTryUrl(model: ModelPrice): string | undefined {
    if (isOpenWebUiChattable(model)) return openWebUiChatUrl(model.name);
    if (["3d", "embedding", "realtime"].includes(model.type)) return undefined;
    if (isModerationModel(model)) return undefined;
    return `${PUBLIC_URLS.root}/play?model=${encodeURIComponent(model.name)}`;
}

export const ModelRow: FC<ModelRowProps> = ({ model }) => {
    const modelDescription = getModelDescriptionWithoutName(model);
    const brandLogoPath = getModelBrandLogoPath(model);
    const CommunityModelIcon = getCommunityModelIcon(model);
    const hasLeadingIcon = Boolean(brandLogoPath || CommunityModelIcon);
    const inputModalities = getModelInputModalities(model);
    const modalityLabel = getModelModalityLabel(model);
    const capabilities = getModelCapabilities(model);
    const capabilityLabel = getModelCapabilityLabel(model);
    const pollinationsTools = hasPollinationsTools(model);
    const showNew = isNewModel(model.addedDate);
    const showPaidOnly = isPaidOnly(model);
    const showAlpha = isAlpha(model);
    const pricing = useModelPricingSelection(model);

    const duration = formatModelDuration(model);
    const baseModel = model.agent ? model.baseModel : undefined;
    const publisher = model.brandUrl && model.publisher;
    const title = getModelDisplayName(model) || model.name;
    // No Try while most recent requests fail. "Down" starts at 20% failures,
    // so a down model can still answer most requests and keeps its Try.
    const mostlyFailing = (model.health?.success_rate ?? 100) < 50;
    const tryUrl = mostlyFailing ? undefined : modelTryUrl(model);
    const isGuardrails = model.name === GUARDRAILS_MODEL;

    // What the model takes, can do and holds, on one line; a thin rule
    // between each group.
    const facts = [
        inputModalities.length > 0 && (
            <Tooltip
                content={
                    <span>
                        <strong className="font-semibold text-theme-text-strong">
                            Input:
                        </strong>{" "}
                        {inputModalities.join(", ")}
                    </span>
                }
                ariaLabel={modalityLabel}
                tapEnabled
                displayContents
            >
                <span className="inline-flex items-center gap-2">
                    {inputModalities.map((key) => {
                        const Icon = MODALITY_ICON[key];
                        return <Icon key={key} className="h-4 w-4" />;
                    })}
                </span>
            </Tooltip>
        ),
        capabilities.length > 0 && (
            <Tooltip
                content={
                    <strong className="font-semibold text-theme-text-strong">
                        {capabilityLabel}
                    </strong>
                }
                ariaLabel={capabilityLabel}
                tapEnabled
                displayContents
            >
                <span className="inline-flex items-center gap-2">
                    {capabilities.map((key) => {
                        const Icon = CAPABILITY_ICON[key];
                        return <Icon key={key} className="h-4 w-4" />;
                    })}
                </span>
            </Tooltip>
        ),
        model.contextLength != null && (
            <ModelFact
                Icon={ContextIcon}
                value={formatCount(model.contextLength)}
                label={`Context window: ${model.contextLength.toLocaleString("en")} tokens`}
            />
        ),
        model.users7d != null && (
            <span className="text-xs">
                {formatCount(model.users7d)} users in 7 days
            </span>
        ),
        duration && (
            <ModelFact
                Icon={ClockIcon}
                value={duration}
                label={`Duration: ${duration}`}
            />
        ),
        model.perUserRpm != null && (
            <PerUserRateLimit
                value={model.perUserRpm}
                shared={model.freeGeneration}
            />
        ),
    ].filter(Boolean);

    // The shared catalog card, as for MCP servers and sandbox templates: all
    // about the model beside its logo, the model id to copy with its health,
    // the price beside.
    return (
        <CatalogCard
            logo={
                hasLeadingIcon ? (
                    <ModelBrandIcon
                        model={model}
                        className="h-8 w-8 opacity-55 text-ink-900"
                    />
                ) : null
            }
            price={
                <ModelPricingLedger
                    modelName={model.displayName ?? model.name}
                    pricing={pricing}
                    showZeroGeneration={model.freeGeneration && !model.free}
                    safetyChecks={model.requiredSafety}
                    className="w-full"
                    align="left"
                    requestBadge={
                        isGuardrails ? (
                            <span className="flex items-center gap-1 whitespace-nowrap text-xs text-theme-text-muted sm:gap-1.5">
                                <BalanceAccessChip
                                    access="quest"
                                    explanation={GUARDRAILS_BALANCE}
                                />
                                <span className="max-sm:sr-only">or</span>
                                <BalanceAccessChip
                                    access="paid"
                                    explanation={GUARDRAILS_BALANCE}
                                />
                            </span>
                        ) : (
                            <BalanceAccessChip
                                access={showPaidOnly ? "paid" : "quest"}
                                freeModel={model.free}
                            />
                        )
                    }
                    hasTools={pollinationsTools}
                    requestEstimate={
                        !model.agent && (
                            <PerPollenEstimate model={model} ledger />
                        )
                    }
                />
            }
            copy={{ value: model.name, label: `Copy model id ${model.name}` }}
            status={
                <>
                    {/* Opens a chat or Play and changes nothing: filled, in
                        the quiet grey of secondary actions, at the size of
                        the card's other controls (the pricing selectors). */}
                    {tryUrl && (
                        <Button
                            as="a"
                            href={tryUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            intent="neutral"
                            size="sm"
                            className="shrink-0"
                            aria-label={`Try ${title} (opens in a new tab)`}
                        >
                            Try
                            <ExternalLinkIcon className="ml-1.5 h-3.5 w-3.5 shrink-0" />
                        </Button>
                    )}
                </>
            }
            title={
                <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-medium leading-tight">
                        <span className="min-w-0 truncate text-theme-text-strong">
                            {title}
                        </span>
                        <ModelStatusChips
                            showNew={showNew}
                            showAlpha={showAlpha}
                            verified={Boolean(model.agent && model.verified)}
                        />
                        {model.requiredSafety?.length ? (
                            <Tooltip
                                triggerAs="span"
                                content={`Required checks: ${safetyNames(model.requiredSafety).join(", ")}. Priced in the Safety line.`}
                                ariaLabel="Required safety checks"
                                displayContents
                            >
                                <Link
                                    to="/models"
                                    search={{ category: "safety" }}
                                    aria-label={`${model.requiredSafety.length} required safety ${model.requiredSafety.length === 1 ? "check" : "checks"}, see prices`}
                                >
                                    <Chip
                                        intent="info"
                                        size="sm"
                                        className="inline-flex items-center gap-1"
                                    >
                                        <ShieldCheckIcon className="h-3 w-3" />
                                        {model.requiredSafety.length === 1
                                            ? "1 check"
                                            : `${model.requiredSafety.length} checks`}
                                    </Chip>
                                </Link>
                            </Tooltip>
                        ) : null}
                        {/* Live, beside the tags: the bars and the state. */}
                        {model.health && (
                            <ModelHealthIndicator
                                health={model.health}
                                communityProxy={Boolean(
                                    model.community && !model.agent,
                                )}
                                showLabel
                            />
                        )}
                    </div>
                    {/* Who made it, under the name beside the logo; the My
                        listings icon says "published by". */}
                    {publisher && (
                        <span className="flex min-w-0 items-center gap-1.5 text-xs text-theme-text-muted">
                            <Tooltip
                                content="Published by"
                                ariaLabel="Published by"
                                tapEnabled
                                displayContents
                            >
                                <CloudUploadIcon className="h-3.5 w-3.5 shrink-0" />
                            </Tooltip>
                            <InlineLink
                                href={model.brandUrl}
                                tone="quiet"
                                className="inline-flex min-w-0 items-center"
                            >
                                <span className="truncate">{publisher}</span>
                            </InlineLink>
                        </span>
                    )}
                </div>
            }
        >
            {modelDescription && <ModelDescription text={modelDescription} />}
            {isGuardrails && (
                <p className="text-xs leading-snug text-theme-text-muted">
                    Called directly, it only scores harmful text.{" "}
                    <InlineLink
                        href={`${PUBLIC_URLS.gen.production}/docs/tag/safety`}
                    >
                        How to use
                    </InlineLink>
                </p>
            )}
            {baseModel && (
                <span className="min-w-0 max-w-full truncate text-xs leading-snug text-theme-text-muted">
                    Base model{" "}
                    <span className="text-theme-text-base">{baseModel}</span>
                </span>
            )}
            {facts.length > 0 && (
                <div className="mt-1 inline-flex min-h-5 flex-wrap items-center gap-2.5 text-theme-text-muted">
                    {facts.map((fact, index) => (
                        <Fragment key={index}>
                            {index > 0 && (
                                <span className="h-3.5 w-px bg-current opacity-30" />
                            )}
                            {fact}
                        </Fragment>
                    ))}
                </div>
            )}
        </CatalogCard>
    );
};
