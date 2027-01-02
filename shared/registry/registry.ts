import { roundPollenLedgerAmount } from "../billing/precision.ts";
import type { SafetyFeature } from "../schemas/safety.ts";
import { AUDIO_SERVICES, type AudioModelName } from "./audio";
import type { CostVariantContext, PricingInput } from "./cost-variants";

// Re-export so consumers can keep importing the variant API from the
// registry entry point (the helpers live in cost-variants.ts to avoid a
// module-evaluation cycle with the service maps).
export {
    type CostVariantContext,
    defineCostVariants,
    longContextAbove,
    matchResolution,
    type PricingInput,
    totalPromptTokens,
} from "./cost-variants";

import { EMBEDDING_SERVICES, type EmbeddingServiceId } from "./embeddings";
import { IMAGE_SERVICES, type ImageModelName } from "./image";
import type { ModelInfo } from "./model-info.ts";
import { MODEL3D_SERVICES, type Model3dName } from "./model3d";
import type { BillingRateDefinition, PricingDimension } from "./public-pricing";
import { REALTIME_SERVICES, type RealtimeModelName } from "./realtime";
import { GUARDRAILS_DEFINITION, GUARDRAILS_MODEL } from "./safety-pricing";
import { TEXT_SERVICES, type TextModelName } from "./text";

export const MODEL_CATEGORIES = [
    "text",
    "image",
    "audio",
    "video",
    "3d",
    "embedding",
    "realtime",
    "decision",
    "safety",
] as const;

export type Category = (typeof MODEL_CATEGORIES)[number];

export const MODEL_INPUT_MODALITIES = [
    "text",
    "image",
    "audio",
    "video",
] as const;

export type ModelInputModality = (typeof MODEL_INPUT_MODALITIES)[number];

export const MODEL_OUTPUT_MODALITIES = [
    "text",
    "image",
    "audio",
    "video",
    "embedding",
    "3d",
] as const;

export type ModelOutputModality = (typeof MODEL_OUTPUT_MODALITIES)[number];

export type UsageType =
    | "promptTextTokens"
    | "promptCachedTokens"
    | "promptCacheWriteTokens"
    | "promptAudioTokens"
    | "promptAudioSeconds"
    | "promptImageTokens"
    | "promptVideoTokens"
    | "promptVideoSeconds"
    | "completionTextTokens"
    | "completionReasoningTokens"
    | "completionAudioTokens"
    | "completionAudioSeconds"
    | "completionImageTokens"
    | "completionVideoSeconds"
    | "completionVideoTokens";

// Usage represents raw usage metrics (tokens, seconds, etc.)
export type Usage = { [K in UsageType]?: number };

export const PRICE_UNITS = ["megapixel", "token", "byte"] as const;

// Billed unit for a usage field whose name or category default misdescribes
// it. `quantity` usage units make one billed unit. Display-only.
export type PriceUnits = Partial<
    Record<UsageType, { unit: (typeof PRICE_UNITS)[number]; quantity?: number }>
>;

// USD-equivalent amounts per usage type, plus what Pollinations pays the provider.
export type UsageCost = Usage & {
    totalCost: number;
};

// USD amounts per usage type, plus what the user is billed.
export type UsagePrice = Usage & {
    totalPrice: number;
};

// Provider cost rates in USD-equivalent per usage unit.
export type CostDefinition = { [K in UsageType]?: number };

// User-facing charge rates in USD per usage unit, derived from cost × multiplier.
export type PriceDefinition = CostDefinition;

export type CostVariantMetadata = {
    label: string;
    description: string;
};

export type ModelName =
    | ImageModelName
    | TextModelName
    | typeof GUARDRAILS_MODEL
    | AudioModelName
    | EmbeddingServiceId
    | RealtimeModelName
    | Model3dName;

export const VIDEO_CAPABILITIES = [
    "start_frame",
    "end_frame",
    "keyframes",
    "reference_images",
    "reference_videos",
    "reference_audios",
    "audio_output",
] as const;

export type VideoCapability = (typeof VIDEO_CAPABILITIES)[number];

/** Values the video `task_type` parameter can take; each model lists its own in `videoTasks`. */
export const VIDEO_TASK_TYPES = [
    "auto",
    "reference",
    "edit",
    "extend",
] as const;

export type VideoTaskType = (typeof VIDEO_TASK_TYPES)[number];

/** Values the media `aspectRatio` parameter accepts. */
export const ASPECT_RATIOS = [
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
    "21:9",
    "9:21",
    "2:1",
    "adaptive",
] as const;

export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export type BillingAdjustmentRule = BillingRateDefinition & {
    // Counts billable units from the response output (stream outputs carry a
    // `streamEvents` array). Returning 0 skips the rule for this request.
    // Provider-specific parsing lives with the rule's provider module
    // (gemini-billing.ts, perplexity-billing.ts) — not in the registry.
    countUnits: (output: unknown, input?: PricingInput) => number;
    // Optional provider-reported unit cost (e.g. Perplexity usage.cost)
    // resolved via the provider module's clamp-and-alert policy. Must never
    // throw. Defaults to the static unitCost when omitted.
    resolveUnitCost?: (
        output: unknown,
        model: string,
        input?: PricingInput,
    ) => number;
};

export type BillingRules = {
    adjustments?: BillingAdjustmentRule[];
    /** Complete provider charge, including tools, when token details cannot reproduce it. */
    resolveTotalCost?: (
        output: unknown,
        input?: PricingInput,
    ) => number | undefined;
    /** Charge published token rates regardless of provider receipts. Supply fixed rates when the public quote differs from the serving route. */
    priceFromUsage?: true | PriceDefinition;
};

// Per-rule billing breakdown, returned in parallel to the numeric usage maps.
// The model's effective priceMultiplier applies uniformly to tokens and
// adjustments alike (there is no per-rule multiplier), so adjustment prices
// are always derivable from costs: price = cost × effective multiplier.
export type BillingAdjustment = {
    ruleId: string;
    kind: string;
    unit: string;
    units: number;
    unitCost: number;
    cost: number;
    price: number;
};

/** One media request as its options and source clips describe it, before it runs. */
export type HoldRequest = {
    resolution?: string;
    quality?: string;
    task?: VideoTaskType;
    pixels: number;
    /** Every input image, references included. */
    images: number;
    referenceImages: number;
    /** Requested output length, else the model's default. */
    seconds: number;
    requestedSeconds?: number;
    /** Total reference video length: measured, else `maxReferenceVideoSeconds`. */
    sourceSeconds: number;
    /** Total reference audio length, when it could be measured. */
    speechSeconds?: number;
    providerUnitCost?: number;
    /** The caller left length and shape open, so they follow the reference video. */
    followsReference: boolean;
};

/** Usage a request is expected to bill, with any pricing facts it implies. */
export type HoldUsage = {
    usage: Usage;
    minimum?: Usage;
    input?: Partial<PricingInput>;
};

export type ModelDefinition = {
    aliases: string[];
    /** Supplier attributed to this route's cost, not its publisher or API protocol.
     * Must resolve in the Economics vendor registry; CI checks all bundled routes.
     */
    provider: string;
    /** Exact gateway-side request cap per Pollinations user. Null/unset means uncapped. */
    perUserRpm?: number | null;
    /** Ordered model ids to try when this model's upstream fails. */
    fallbacks?: string[];
    /** Upstream statuses required before trying this fallback route. */
    fallbackOnStatuses?: number[];
    /** Input safety features callers cannot disable for this model. */
    requiredSafetyFeatures?: SafetyFeature[];
    /** Human-readable model publisher, e.g. "OpenAI" or "Anthropic". */
    publisher: string;
    category: Category;
    cost: CostDefinition;
    /** Rate reported audio/video input tokens without advertising those modalities. */
    billMediaInputAsText?: boolean;
    // Named alternate rate sheets, merged over `cost` when selectCostVariant
    // picks one (keys not listed in a variant inherit the base rate). Rates
    // are always data — selectors return a NAME, never a number. Provider
    // tiers (long-context, resolution) each map to one named sheet here.
    costVariants?: Record<string, CostDefinition>;
    // Public explanation for every named rate sheet. Kept alongside the
    // selector so /models and the dashboard can disclose when alternate rates
    // apply without attempting to serialize selector code.
    costVariantMetadata?: Record<string, CostVariantMetadata>;
    // Public label for the base rate sheet selected when no named variant
    // applies, such as "720p" or "≤272K context".
    defaultCostVariantLabel?: string;
    pricingDimensions?: PricingDimension[];
    // Picks the rate sheet for one request, evaluated once at billing time
    // inside calculateUsageBilling. Must be pure and never throw. Returning
    // undefined (or an unknown name — warned) bills at base rates. Selection
    // is code; money is data.
    selectCostVariant?: (context: CostVariantContext) => string | undefined;
    // Provider cost to customer price multiplier. Required on every model — there is
    // no implicit default. Typical values: 1 (sold at cost) or 1.5 (paid markup).
    priceMultiplier: number;
    // Override the multiplier for a named cost variant when customer tiers
    // differ from the provider's tiers (e.g. flat-cost long-context inference).
    priceMultiplierVariants?: Record<string, number>;
    billing?: BillingRules;
    // Date the model was added to the registry (ms epoch). Set once, never updated.
    addedDate: number;
    // User-facing metadata
    title: string; // Human display name, e.g. "FLUX.1 Kontext"
    brandUrl?: string;
    brandIconUrl?: string;
    // Backward compatibility: public descriptions currently include the title
    // prefix ("Title - description"). Prefer `title` for display names.
    description?: string;
    inputModalities?: ModelInputModality[];
    outputFormats?: ModelInfo["output_formats"];
    outputModalities?: ModelOutputModality[];
    tools?: boolean;
    /** Controls honored by this model through `/v1/chat/completions`. */
    supportedParameters?: string[];
    reasoning?: boolean;
    search?: boolean;
    /** False when search is available through a fallback only. */
    primarySupportsSearch?: boolean;
    codeExecution?: boolean;
    contextLength?: number;
    voices?: string[];
    /** Audio only: needs `instructions`, which Chat and Responses cannot carry, so those routes are not offered. */
    requiresInstructions?: boolean;
    isSpecialized?: boolean;
    // Paid-only backups require paid credit unless the shared Quest budget covers them.
    paidOnly: boolean;
    alpha?: boolean; // Experimental models with potential instability
    // Flat per-generation pricing (one fee per request, independent of output
    // size/length). Lets the pricing UI show a "/gen" badge instead of guessing
    // a per-second rate from a per-token cost. Used to disambiguate flat-fee
    // audio (e.g. Stable Audio) from per-character TTS, which share cost fields.
    flatRate?: boolean;
    priceUnits?: PriceUnits;
    /** Speech billed per Unicode character (an emoji is one) instead of per UTF-16 unit. */
    billsUnicodeCharacters?: boolean;
    hidden?: boolean; // Hidden from /models endpoints and dashboard, but still usable via API
    /** Internal provider route: hidden from discovery and rejected when selected by a caller. */
    fallbackOnly?: boolean;
    /** Reserved for one account: to every other caller the model doesn't exist, as with a private community endpoint. */
    ownerUserId?: string;
    /** Change when the same request starts producing different media, so old cached results are not served. */
    cacheVersion?: string;
    supportedEndpoints?: string[]; // Override the default endpoints for specialized models
    // Supported output resolutions; first entry is the default.
    resolutions?: string[];
    /** Media only: the only `aspectRatio` values accepted. Without a list, every value except 2:1 is accepted. */
    aspectRatios?: readonly AspectRatio[];
    /** Fixed shapes offered by a permissive adapter. Discovery only, never a request allowlist. */
    selectableAspectRatios?: readonly AspectRatio[];
    /** Image only: the only width×height values accepted, as "WxH"; first entry is the default. */
    sizes?: string[];
    videoCapabilities?: VideoCapability[]; // Video-only: which frame controls the provider supports
    videoTasks?: VideoTaskType[]; // Video-only: `task_type` values the model accepts
    minDuration?: number; // Video and audio: minimum accepted duration in seconds
    maxDuration?: number; // Video and audio: maximum accepted duration in seconds
    defaultDuration?: number; // Video-only: duration when caller omits the param
    minBilledSeconds?: number; // Video-only: seconds the provider bills at least per clip
    billedSecondsFollowReference?: boolean; // Video-only: with a reference video, the provider bills the output length it picks, up to maxPickedSeconds, else the requested duration, else maxDuration
    maxPickedSeconds?: number; // Video-only: longest output the provider picks from a reference video when it ignores the requested duration
    maxReferenceVideoSeconds?: number; // Video-only: total reference video seconds the provider accepts; sizes a hold when a clip's length cannot be read
    billedSecondsFollowSpeech?: boolean; // Video-only: the reference audio sets the billed output length
    /**
     * Media only: the usage to reserve when the listed rates and options alone
     * do not give it (tokens, megapixels, provider units, source seconds).
     * Priced like any usage. Never used to settle a charge.
     */
    holdUsage?: (request: HoldRequest) => HoldUsage | undefined;
    allowedDurations?: number[]; // Video and audio: explicit set of valid durations (overrides min/max range)
    durationStep?: number; // Video-only: duration must be a multiple of this value
    maxReferenceImages?: number; // Video guidance (reference_images) or other models' input images. Excludes keyframes.
    frameConflicts?: ModelInfo["frame_conflicts"];
    maxReferenceVideos?: number; // Models with video input: effective accepted reference videos
    maxReferenceAudios?: number; // Models with audio input: effective accepted reference audio clips
    audioInputConstraints?: ModelInfo["audio_input_constraints"];
    transcriptionOptions?: ModelInfo["transcription_options"];
    supportsTransparency?: boolean; // Image-only: `transparent=true` returns a PNG with alpha; other models reject it
    /** Output-token limit enforced on public requests and fallback routes. */
    maxCompletionTokens?: number;
    /** Raise smaller positive output limits to this value before dispatch and reservation. */
    outputTokenFloor?: number;
    /** False when the model rejects JSON/structured output requests. */
    supportsStructuredOutput?: boolean;
    /** False when the model answers JSON mode (json_object) with no content but honors json_schema. */
    supportsJsonMode?: boolean;
    /** False when the fallback cannot return requested log probabilities. */
    supportsLogprobs?: boolean;
    /** False when the fallback returns one answer whatever `n` asks for. */
    supportsMultipleChoices?: boolean;
    /** False when the fallback's Chat adapter cannot forward verbosity. */
    supportsChatVerbosity?: boolean;
    /** False when the route only supports automatic prompt caching. */
    supportsExplicitPromptCache?: boolean;
    /** False when repetition and presence/frequency penalties are mutually exclusive. */
    supportsCombinedPenalties?: boolean;
    /** False when the upstream has no SSE; Gen buffers `stream: true` calls. */
    supportsStreaming?: boolean;
};

// Helper: Convert usage counts to rated USD cost or customer charge.
// When a usage type is reported by upstream but the registry has no rate for it,
// log a warning (so we know which (model, usageType) pair needs adding) and bill
// that line as 0. Throwing here drops the whole tracking event and creates a
// silent billing leak.
function convertUsage(
    usage: Usage,
    rateDefinition: CostDefinition,
    model: string,
): Usage {
    const rates = withImageInputRate(effectiveRates(rateDefinition));
    const convertedUsage = Object.fromEntries(
        Object.entries(usage).map(([usageType, amount]) => {
            if (amount === 0) return [usageType, 0];
            const usageTypeWithFallback =
                usageType === "completionReasoningTokens"
                    ? "completionTextTokens"
                    : usageType;
            const conversionRate = rates[usageTypeWithFallback as UsageType];
            if (conversionRate === undefined) {
                console.warn(
                    `[registry] Missing conversion rate: model=${model.toString()} usageType=${usageType} amount=${amount} — billing 0 for this line`,
                );
                return [usageType, 0];
            }
            return [usageType, amount * conversionRate];
        }),
    );
    return convertedUsage as Usage;
}

// Cached and cache-write tokens without their own rate bill at the text input
// rate: a provider that publishes no separate rate for them charges them as
// input. A sheet states a discount, a premium or a real 0 explicitly, and an
// explicit rate wins. Media tokens get no such default.
export function effectiveRates(rates: CostDefinition): CostDefinition {
    const input = rates.promptTextTokens;
    if (input === undefined) return rates;
    return {
        ...rates,
        promptCachedTokens: rates.promptCachedTokens ?? input,
        promptCacheWriteTokens: rates.promptCacheWriteTokens ?? input,
    };
}

// Image tokens without their own rate bill at the text input rate: the usage
// parser carves them out of the provider's prompt tokens, which it charges as
// input. An explicit image rate, including 0, wins.
export function withImageInputRate(rates: CostDefinition): CostDefinition {
    return rates.promptImageTokens === undefined &&
        rates.promptTextTokens !== undefined
        ? { ...rates, promptImageTokens: rates.promptTextTokens }
        : rates;
}

export function derivePrice(
    costDefinition: CostDefinition,
    priceMultiplier: number,
): PriceDefinition {
    if (priceMultiplier === 1) return costDefinition;
    return Object.fromEntries(
        Object.entries(costDefinition).map(([k, v]) => [
            k,
            (v as number) * priceMultiplier,
        ]),
    ) as PriceDefinition;
}

// Resolve the variant name for one request. Never throws: a throwing or
// misconfigured selector logs and falls back to base rates — a selector bug
// must never drop the tracking event or bill zero.
export type CostVariantSelectionStatus =
    | "base"
    | "selected"
    | "unknown"
    | "selector_error";

type CostVariantSelection = {
    name?: string;
    status: CostVariantSelectionStatus;
};

function selectCostVariant(
    model: string,
    usage: Usage,
    svc: ModelDefinition,
    input?: PricingInput,
): CostVariantSelection {
    if (!svc.selectCostVariant) return { status: "base" };
    let name: string | undefined;
    try {
        name = svc.selectCostVariant({ usage, input });
    } catch (error) {
        console.warn(
            `[registry] selectCostVariant threw for model=${model} — billing base rates`,
            error,
        );
        return { status: "selector_error" };
    }
    if (name === undefined) return { status: "base" };
    if (!svc.costVariants?.[name]) {
        console.warn(
            `[registry] Unknown cost variant "${name}" for model=${model} — billing base rates`,
        );
        return { status: "unknown" };
    }
    return { name, status: "selected" };
}

function calculateLinearCost(
    model: string,
    usage: Usage,
    costDefinition: CostDefinition,
): UsageCost {
    const usageCost = convertUsage(usage, costDefinition, model);
    const totalCost = Object.values(usageCost).reduce(
        (total, cost) => total + cost,
        0,
    );
    return {
        ...usageCost,
        totalCost,
    };
}

// Single source of truth: the per-rule breakdown. Cost/price totals are derived
// from this so there is no duplicated rule loop. The registry stays generic:
// each rule brings its own counter and (optionally) provider-cost resolution.
export function calculateBillingAdjustments(
    svc: ModelDefinition,
    output: unknown,
    model: string,
    input?: PricingInput,
    priceMultiplier = svc.priceMultiplier,
): BillingAdjustment[] {
    const adjustments: BillingAdjustment[] = [];
    for (const rule of svc.billing?.adjustments ?? []) {
        const units = rule.countUnits(output, input);
        if (units === 0) continue;
        const unitCost =
            rule.resolveUnitCost?.(output, model, input) ?? rule.unitCost;
        const cost = units * unitCost;
        adjustments.push({
            ruleId: rule.id,
            kind: rule.kind,
            unit: rule.unit,
            units,
            unitCost,
            cost,
            price: cost * priceMultiplier,
        });
    }
    return adjustments;
}

// Full billing for one model definition. Fallbacks rate the served and quoted
// definitions independently because their costs, prices, and rules may differ.
export type UsageBilling = {
    cost: UsageCost;
    price: UsagePrice;
    adjustments: BillingAdjustment[];
    // Effective per-unit USD price sheet (cost variant × multiplier), not
    // the request-time base sheet. Provider-reported billing units can differ
    // from public usage units, so this sheet alone may not reproduce totals
    // overridden by providerBilling; those use its units and unitCost.
    priceDefinition: PriceDefinition;
    // Name of the applied cost variant, if any (financial identity — distinct
    // from modelUsed, which stays observational).
    costVariant?: string;
    // Distinguishes a normal base-rate request from selector failures that
    // safely fell back to base rates.
    costVariantStatus: CostVariantSelectionStatus;
    /**
     * What the model that actually ran would have been charged for this usage.
     * Equal to `price.totalPrice` unless a fallback served, where it is what
     * bounds the serving owner's reward — they are paid on their own listing,
     * not on the (higher) one the caller bought.
     */
    servedPrice: number;
};

export type UsageBillingInput = {
    model: string;
    usage: Usage;
    /** Whose upstream ran — decides what the generation cost us. */
    servedBy: ModelDefinition;
    /**
     * Whose listing the caller bought — decides what they are charged. Defaults
     * to the model that served, which is every case except a fallback.
     */
    quotedBy?: ModelDefinition;
    output?: unknown;
    /**
     * Normalized request facts that select a cost variant. Applied to both
     * sides of a fallback: each definition picks the variant from its own
     * sheet, so the caller's tier and the server's tier stay independent.
     */
    input?: PricingInput;
};

/**
 * Rates one usage against one model definition.
 *
 * Price is the cost scaled by that definition's multiplier, so it cannot be
 * borrowed across definitions: community endpoints carry per-usage-type rate
 * vectors their owners set, and rescaling one owner's cost by another's
 * multiplier would invent a price neither of them published.
 */
function rateAgainst(
    model: string,
    usage: Usage,
    svc: ModelDefinition,
    output?: unknown,
    input?: PricingInput,
): Omit<UsageBilling, "servedPrice"> {
    const selection = selectCostVariant(model, usage, svc, input);
    const costVariant = selection.name;
    const priceMultiplier = getPriceMultiplier(svc, costVariant);
    const adjustments = calculateBillingAdjustments(
        svc,
        output,
        model,
        input,
        priceMultiplier,
    );
    const adjustmentCost = adjustments.reduce((total, a) => total + a.cost, 0);
    const adjustmentPrice = adjustments.reduce(
        (total, a) => total + a.price,
        0,
    );

    const rates = costVariant
        ? { ...svc.cost, ...svc.costVariants?.[costVariant] }
        : svc.cost;
    const effectiveCost =
        svc.billMediaInputAsText && rates.promptTextTokens !== undefined
            ? {
                  ...(usage.promptAudioTokens && {
                      promptAudioTokens: rates.promptTextTokens,
                  }),
                  ...(usage.promptVideoTokens && {
                      promptVideoTokens: rates.promptTextTokens,
                  }),
                  ...rates,
              }
            : rates;
    const usageCost = calculateLinearCost(model, usage, effectiveCost);
    const cost =
        adjustmentCost === 0
            ? usageCost
            : {
                  ...usageCost,
                  totalCost: usageCost.totalCost + adjustmentCost,
              };

    const fixedPrices = svc.billing?.priceFromUsage;
    const usagePrice =
        typeof fixedPrices === "object"
            ? convertUsage(usage, fixedPrices, model)
            : (Object.fromEntries(
                  Object.entries(usageCost)
                      .filter(([usageType]) => usageType !== "totalCost")
                      .map(([usageType, usageTypeCost]) => [
                          usageType,
                          (usageTypeCost as number) * priceMultiplier,
                      ]),
              ) as Usage);
    const tokenTotalPrice = Object.values(usagePrice).reduce(
        (total, price) => total + price,
        0,
    );
    const price = {
        ...usagePrice,
        totalPrice: roundPollenLedgerAmount(tokenTotalPrice + adjustmentPrice),
    };

    // Opt-in provider totals include search; adjustments remain an informational breakdown.
    const reportedCost = svc.billing?.resolveTotalCost?.(output, input);

    return {
        cost: reportedCost === undefined ? cost : { totalCost: reportedCost },
        price:
            reportedCost === undefined || svc.billing?.priceFromUsage
                ? price
                : {
                      totalPrice: roundPollenLedgerAmount(
                          reportedCost * priceMultiplier,
                      ),
                  },
        adjustments,
        priceDefinition:
            typeof fixedPrices === "object"
                ? fixedPrices
                : derivePrice(effectiveCost, priceMultiplier),
        costVariant,
        costVariantStatus: selection.status,
    };
}

/**
 * What the generation cost us, and what the caller pays for it.
 *
 * Trusted provider billing units and their rate replace estimated cost;
 * price is that cost times the serving model's multiplier. A fallback still
 * charges the requested listing's price.
 */
export function calculateUsageBilling({
    model,
    usage,
    servedBy,
    quotedBy = servedBy,
    output,
    input,
}: UsageBillingInput): UsageBilling {
    const served = rateAgainst(model, usage, servedBy, output, input);
    // Provider units need not match public usage units (e.g. weighted video
    // seconds), so the receipt gives a total, not a per-usage-type breakdown.
    if (input?.providerBilling) {
        const totalCost =
            input.providerBilling.units * input.providerBilling.unitCost;
        served.cost = { totalCost };
        served.price = {
            totalPrice: roundPollenLedgerAmount(
                totalCost * getPriceMultiplier(servedBy, served.costVariant),
            ),
        };
    }
    if (quotedBy === servedBy) {
        return { ...served, servedPrice: served.price.totalPrice };
    }
    // Rated independently rather than rescaled: see rateAgainst.
    const quoted = rateAgainst(model, usage, quotedBy, output, input);
    const selectionStatuses = [
        served.costVariantStatus,
        quoted.costVariantStatus,
    ];
    const costVariantStatus = selectionStatuses.includes("selector_error")
        ? "selector_error"
        : selectionStatuses.includes("unknown")
          ? "unknown"
          : quoted.costVariantStatus;
    return {
        cost: served.cost,
        adjustments: served.adjustments,
        price: quoted.price,
        servedPrice: served.price.totalPrice,
        // The rate sheet and variant identify what the caller was billed. The
        // status is a health signal, so a failure on either side takes priority.
        priceDefinition: quoted.priceDefinition,
        costVariant: quoted.costVariant,
        costVariantStatus,
    };
}

const MODEL_REGISTRY = {
    ...TEXT_SERVICES,
    [GUARDRAILS_MODEL]: GUARDRAILS_DEFINITION,
    ...IMAGE_SERVICES,
    ...AUDIO_SERVICES,
    ...EMBEDDING_SERVICES,
    ...REALTIME_SERVICES,
    ...MODEL3D_SERVICES,
} as Record<ModelName, ModelDefinition>;

/**
 * Resolve a model name from a canonical name or alias
 * @param model - Model name or alias
 * @returns Resolved canonical model name
 * @throws Error if model is not found
 */
export function resolveModelName(model: string): ModelName {
    if (MODEL_REGISTRY[model as ModelName]) {
        return model as ModelName;
    }
    for (const [modelName, service] of Object.entries(MODEL_REGISTRY)) {
        if (service.aliases.includes(model)) {
            return modelName as ModelName;
        }
    }
    throw new Error(
        `Invalid model or alias: "${model}". Must be a valid model name or alias.`,
    );
}

/**
 * Get all bundled registry model names, including hidden provider routes.
 */
export function getModels(): ModelName[] {
    return Object.keys(MODEL_REGISTRY) as ModelName[];
}

/**
 * Get text model names
 */
function getTextModels(): (TextModelName | typeof GUARDRAILS_MODEL)[] {
    return [
        ...(Object.keys(TEXT_SERVICES) as TextModelName[]),
        GUARDRAILS_MODEL,
    ];
}

/**
 * Get image model names
 */
function getImageModels(): ImageModelName[] {
    return Object.keys(IMAGE_SERVICES) as ImageModelName[];
}

/**
 * Get audio model names
 */
function getAudioModels(): AudioModelName[] {
    return Object.keys(AUDIO_SERVICES) as AudioModelName[];
}

/**
 * Get 3D model names
 */
function getModel3dModels(): Model3dName[] {
    return Object.keys(MODEL3D_SERVICES) as Model3dName[];
}

function filterVisible<TModelName extends ModelName>(
    ids: TModelName[],
): TModelName[] {
    return ids.filter((id) =>
        isVisibleModelDefinition(MODEL_REGISTRY[id] as ModelDefinition),
    );
}

/** Receipt-only accounting doesn't add a charge when the price comes from token rates. */
export function hasAdditionalBilling(definition: ModelDefinition): boolean {
    const billing = definition.billing;
    return Boolean(
        billing && (!billing.priceFromUsage || billing.adjustments?.length),
    );
}

/** The catalog's flat-rate rule: an explicit `flatRate`, or an image model with no prompt-token rate. */
export const isFlatRateModel = (definition: ModelDefinition): boolean =>
    definition.flatRate ??
    (definition.category === "image" &&
        definition.cost.promptTextTokens === undefined);

/** No request can bill: every rate sheet is zero and no billing rule adds a charge. */
export const isFreeModel = (definition: ModelDefinition): boolean =>
    !definition.billing &&
    getCostSheetsForModel(definition).every((sheet) =>
        Object.values(sheet).every((rate) => rate === 0),
    );

// Agents can bill the caller for delegated work even when their own price is zero.
export function sharesFreeModelLimits(
    definition: ModelDefinition,
    agent = false,
): boolean {
    return !agent && isFreeModel(definition);
}

/** Why the registry refuses this duration for the model, or undefined when it accepts it. */
export function durationError(
    model: string,
    { minDuration, maxDuration, allowedDurations }: ModelDefinition,
    duration: number,
): string | undefined {
    const accepted = allowedDurations
        ? allowedDurations.includes(duration)
        : duration >= (minDuration ?? duration) &&
          duration <= (maxDuration ?? duration);
    if (accepted) return undefined;
    const range =
        allowedDurations?.join(", ") ?? `${minDuration}-${maxDuration}`;
    return `Unsupported duration for ${model}: ${duration}. It accepts ${range} seconds.`;
}

export const isVisibleModelDefinition = (
    definition: ModelDefinition,
): boolean => definition.hidden !== true && definition.fallbackOnly !== true;

export const getVisibleTextModels = () => filterVisible(getTextModels());
export const getVisibleImageModels = () => filterVisible(getImageModels());
export const getVisibleAudioModels = () => filterVisible(getAudioModels());
export const getVisibleEmbeddingModels = () =>
    filterVisible(Object.keys(EMBEDDING_SERVICES) as EmbeddingServiceId[]);
export const getVisibleRealtimeModels = () =>
    filterVisible(Object.keys(REALTIME_SERVICES) as RealtimeModelName[]);
export const getVisibleModel3dModels = () => filterVisible(getModel3dModels());

/**
 * Get a model definition from the bundled registry.
 *
 * This only covers built-in Pollinations models. Runtime models, such as
 * community endpoints, should be resolved at the request boundary and then
 * passed around as a `ModelDefinition`.
 */
export function getRegistryModelDefinition(model: ModelName): ModelDefinition {
    const definition = MODEL_REGISTRY[model];
    if (!definition) {
        throw new Error(`Invalid model: "${model}"`);
    }
    return definition;
}

/** Characters a speech model bills for `text`; reserving and billing both use it. */
export const billedCharacters = (
    definition: ModelDefinition,
    text: string,
): number =>
    definition.billsUnicodeCharacters ? [...text].length : text.length;

export function getPriceDefinitionForModel(
    svc: ModelDefinition,
    variant?: string,
): PriceDefinition {
    const fixedPrices = svc.billing?.priceFromUsage;
    if (typeof fixedPrices === "object") return fixedPrices;
    return derivePrice(
        variant ? { ...svc.cost, ...svc.costVariants?.[variant] } : svc.cost,
        getPriceMultiplier(svc, variant),
    );
}

function getPriceMultiplier(svc: ModelDefinition, variant?: string): number {
    return (
        (variant ? svc.priceMultiplierVariants?.[variant] : undefined) ??
        svc.priceMultiplier
    );
}

/** Every cost sheet a model can bill at: its base cost and each variant over it. */
export function getCostSheetsForModel(svc: ModelDefinition): CostDefinition[] {
    return [
        svc.cost,
        ...Object.values(svc.costVariants ?? {}).map((variant) => ({
            ...svc.cost,
            ...variant,
        })),
    ];
}

/**
 * True when `target` costs no more than `primary` for every usage type, both
 * read as billed (`effectiveRates`). A usage type the primary does not price
 * counts as free, so a target that charges for it is rejected.
 */
export function isFallbackPricingAllowed(
    primary: PriceDefinition,
    target: PriceDefinition,
): boolean {
    const quoted = effectiveRates(primary);
    return Object.entries(effectiveRates(target)).every(
        ([usageType, price]) =>
            (price ?? 0) <= (quoted[usageType as UsageType] ?? 0),
    );
}

/**
 * Get cost definition for a public model name
 */
export function getCostDefinition(model: ModelName): CostDefinition | null {
    return MODEL_REGISTRY[model]?.cost ?? null;
}

/**
 * Get the USD price definition for a public model name (cost × multiplier)
 */
export function getPriceDefinition(model: ModelName): PriceDefinition | null {
    const svc = MODEL_REGISTRY[model];
    if (!svc) return null;
    return getPriceDefinitionForModel(svc);
}

/**
 * Calculate cost for a model based on usage
 */
export function calculateCost(
    model: ModelName,
    usage: Usage,
    output?: unknown,
    input?: PricingInput,
): UsageCost {
    const svc = MODEL_REGISTRY[model];
    if (!svc)
        throw new Error(
            `Failed to get current cost for model: ${model.toString()}`,
        );
    return calculateCostForModelDefinition(model, usage, svc, output, input);
}

export function calculateCostForModelDefinition(
    model: string,
    usage: Usage,
    svc: ModelDefinition,
    output?: unknown,
    input?: PricingInput,
): UsageCost {
    return calculateUsageBilling({ model, usage, servedBy: svc, output, input })
        .cost;
}

/**
 * Calculate price for a model based on usage
 */
export function calculatePrice(
    model: ModelName,
    usage: Usage,
    output?: unknown,
    input?: PricingInput,
): UsagePrice {
    const svc = MODEL_REGISTRY[model];
    if (!svc)
        throw new Error(
            `Failed to get current price for model: ${model.toString()}`,
        );
    return calculatePriceForModelDefinition(model, usage, svc, output, input);
}

export function calculatePriceForModelDefinition(
    model: string,
    usage: Usage,
    svc: ModelDefinition,
    output?: unknown,
    input?: PricingInput,
): UsagePrice {
    return calculateUsageBilling({ model, usage, servedBy: svc, output, input })
        .price;
}
