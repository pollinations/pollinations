/**
 * Price arithmetic for Pollinations models, from the live `GET /models` catalog.
 *
 * The catalog lists every rate in pollen (1 pollen = 1 US dollar) per billing
 * unit. This module only multiplies those listed rates by the usage a caller
 * describes; it never guesses a provider-metered unit. Totals follow the ledger
 * rule: rounded to 1e-8 pollen.
 */

export const POLLEN_PRECISION = 8;

/** Input field -> catalog pricing key, kind and display unit. */
export const USAGE_FIELDS = [
    ["prompt_text_tokens", "promptTextTokens", "input", "token"],
    ["cached_tokens", "promptCachedTokens", "input", "cached token"],
    ["prompt_image_tokens", "promptImageTokens", "input", "token"],
    ["prompt_audio_tokens", "promptAudioTokens", "input", "token"],
    ["prompt_audio_seconds", "promptAudioSeconds", "input", "second"],
    ["prompt_video_tokens", "promptVideoTokens", "input", "token"],
    ["prompt_video_seconds", "promptVideoSeconds", "input", "second"],
    ["completion_text_tokens", "completionTextTokens", "output", "token"],
    ["reasoning_tokens", "completionReasoningTokens", "output", "token"],
    ["completion_image_tokens", "completionImageTokens", "output", "token"],
    ["completion_audio_tokens", "completionAudioTokens", "output", "token"],
    ["completion_audio_seconds", "completionAudioSeconds", "output", "second"],
    ["completion_video_tokens", "completionVideoTokens", "output", "token"],
    ["completion_video_seconds", "completionVideoSeconds", "output", "second"],
];

/** Small, explicitly stated workloads for callers that do not track tokens. */
export const PRESETS = {
    text_short: {
        prompt_text_tokens: 1000,
        completion_text_tokens: 300,
    },
    text_long: {
        prompt_text_tokens: 10000,
        completion_text_tokens: 2000,
    },
    transcribe_1min: {
        prompt_audio_seconds: 60,
    },
};

export const USAGE_NOTES =
    "Usage units follow the billing units in the catalog pricing keys: tokens, seconds, or megapixels for models whose image rate declares pricing_units.unit = megapixel.";

export function roundLedger(amount) {
    if (!Number.isFinite(amount)) throw new RangeError("Amount must be finite");
    const factor = 10 ** POLLEN_PRECISION;
    const rounded = Math.round(amount * factor) / factor;
    return rounded === 0 ? 0 : rounded;
}

function roundLine(amount) {
    const factor = 1e10;
    const rounded = Math.round(amount * factor) / factor;
    return rounded === 0 ? 0 : rounded;
}

/** `/models` answers with an array; accept an envelope too. */
export function listOf(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.data)) return payload.data;
    return [];
}

/** Find a model by canonical name or alias. */
export function resolveModel(models, query) {
    const wanted = String(query ?? "").trim();
    if (!wanted) return null;
    const lower = wanted.toLowerCase();
    return (
        models.find((model) => model.name === wanted) ??
        models.find((model) => (model.aliases ?? []).includes(wanted)) ??
        models.find((model) => model.name?.toLowerCase() === lower) ??
        models.find((model) =>
            (model.aliases ?? []).some(
                (alias) => alias.toLowerCase() === lower,
            ),
        ) ??
        null
    );
}

function numericRates(pricing) {
    const rates = {};
    for (const [key, value] of Object.entries(pricing ?? {})) {
        if (key === "currency") continue;
        const rate = typeof value === "number" ? value : Number(value);
        if (Number.isFinite(rate)) rates[key] = rate;
    }
    return rates;
}

/** Pick base rates or a named pricing variant. */
export function priceSheetFor(model, variant) {
    const baseRates = numericRates(model.pricing);
    const variants = Array.isArray(model.pricing_variants)
        ? model.pricing_variants
        : [];
    const defaultLabel =
        typeof model.pricing_default_label === "string"
            ? model.pricing_default_label
            : "base rates";

    const pricingUnits = model.pricing_units ?? {};
    if (variant === undefined || variant === null || variant === "") {
        return {
            rates: baseRates,
            pricing_units: pricingUnits,
            variant: null,
            label: defaultLabel,
            description: undefined,
            variants,
        };
    }
    const wanted = String(variant).trim().toLowerCase();
    const match = variants.find(
        (entry) =>
            typeof entry?.name === "string" &&
            entry.name.toLowerCase() === wanted,
    );
    if (!match) {
        const names = variants.map((entry) => entry.name);
        throw new Error(
            names.length === 0
                ? `Model "${model.name}" has no pricing variants. Omit variant to use its base rates.`
                : `Model "${model.name}" has no pricing variant "${variant}". Available variants: ${names.join(", ")}.`,
        );
    }
    return {
        rates: { ...baseRates, ...numericRates(match.pricing) },
        pricing_units: pricingUnits,
        variant: match.name,
        label: match.label ?? match.name,
        description: match.description,
        variants,
    };
}

/** Merge preset units with explicit fields; explicit fields win. */
export function usageFromInput(input) {
    const usage = {};
    if (input.preset) {
        const preset = PRESETS[input.preset];
        if (!preset) {
            throw new Error(
                `Unknown preset "${input.preset}". Available presets: ${Object.keys(PRESETS).join(", ")}.`,
            );
        }
        Object.assign(usage, preset);
    }
    for (const [field] of USAGE_FIELDS) {
        const value = input[field];
        if (value !== undefined) usage[field] = value;
    }
    return usage;
}

function modelSummary(model, keyedNames) {
    return {
        name: model.name,
        title: model.title ?? model.name,
        category: model.category ?? "unknown",
        paid_only: model.paid_only === true,
        available_with_your_key: keyedNames ? keyedNames.has(model.name) : null,
        input_modalities: model.input_modalities ?? [],
        output_modalities: model.output_modalities ?? [],
        supported_endpoints: model.supported_endpoints ?? [],
    };
}

function variantList(variants) {
    return variants.map((entry) => ({
        name: entry.name,
        label: entry.label ?? entry.name,
        description: entry.description ?? undefined,
    }));
}

function adjustmentsList(model) {
    const list = Array.isArray(model.pricing_adjustments)
        ? model.pricing_adjustments
        : [];
    return list.map((entry) => ({
        label: entry.label ?? entry.kind ?? entry.name,
        price: Number(entry.price),
        unit: entry.unit,
        quantity: entry.quantity,
        currency: entry.currency ?? "pollen",
    }));
}

function flatRateImageLine(rates, sheet, input, notes) {
    const field = "completionImageTokens";
    const rate = rates[field];
    if (rate === undefined) return null;
    const unitInfo = sheet.pricing_units?.[field];
    const perMegapixel = unitInfo?.unit === "megapixel";
    if (perMegapixel) {
        const perUnit = Number(unitInfo.quantity ?? 1) || 1;
        const megapixels = input.megapixels ?? 1;
        if (input.megapixels === undefined) {
            notes.push(
                "Assumed 1 megapixel for the output image; pass megapixels to price another size.",
            );
        }
        return {
            field,
            kind: "per_megapixel",
            quantity: megapixels,
            unit: "megapixel",
            rate: roundLine(rate * perUnit),
            cost: rate * perUnit * megapixels,
        };
    }
    notes.push(
        "This model is flat-rate: one generation is charged at its listed rate, whatever the size or token count.",
    );
    if (input.megapixels !== undefined) {
        notes.push(
            "megapixels was ignored because this model is not priced per megapixel.",
        );
    }
    return {
        field,
        kind: "per_generation",
        quantity: 1,
        unit: "image",
        rate,
        cost: rate,
    };
}

/**
 * Price one call of one model.
 *
 * @param {object} model Catalog entry from GET /models.
 * @param {object} input Tool input with usage fields.
 * @param {{ keyedNames?: Set<string> | null }} [options]
 */
export function estimateCost(model, input = {}, options = {}) {
    const keyedNames = options.keyedNames ?? null;
    const sheet = priceSheetFor(model, input.variant);
    const rates = sheet.rates;
    const usage = usageFromInput(input);
    const notes = [];
    const lineItems = [];
    const unpriced = [];
    const requests = input.requests ?? 1;
    const flat = model.flat_rate === true;
    let sum = 0;

    const addLine = (field, kind, quantity, unit, rate, cost) => {
        lineItems.push({
            field,
            kind,
            quantity,
            unit,
            rate: roundLine(rate),
            cost: roundLine(cost),
        });
        sum += cost;
    };

    // Completion image tokens: flat-rate models charge once per generation
    // (or per megapixel when pricing_units says so).
    if (flat) {
        const line = flatRateImageLine(rates, sheet, input, notes);
        if (line) {
            addLine(
                line.field,
                line.kind,
                line.quantity,
                line.unit,
                line.rate,
                line.cost,
            );
        }
    }

    // Input images: only flat-rate models can be priced per input image here.
    const inputImages = input.input_images ?? 0;
    if (inputImages > 0) {
        const field = "promptImageTokens";
        const rate = rates[field] ?? rates.promptTextTokens;
        const unitInfo = sheet.pricing_units?.[field];
        if (flat && rate !== undefined) {
            if (unitInfo?.unit === "megapixel") {
                const perUnit = Number(unitInfo.quantity ?? 1) || 1;
                const megapixels = input.megapixels ?? 1;
                notes.push(
                    "Input images are assumed to have the same megapixels as the output image.",
                );
                const quantity = inputImages * megapixels;
                addLine(
                    field,
                    "per_input_megapixel",
                    quantity,
                    "megapixel",
                    rate * perUnit,
                    rate * perUnit * quantity,
                );
            } else {
                addLine(
                    field,
                    "per_input_image",
                    inputImages,
                    "image",
                    rate,
                    rate * inputImages,
                );
            }
        } else if (rate === undefined) {
            unpriced.push(field);
        } else {
            notes.push(
                "This model is not flat-rate, so input_images was not priced; pass prompt_image_tokens (or prompt_audio_seconds / prompt_video_seconds) instead.",
            );
        }
    }

    for (const [field, pricingKey, kind, unit] of USAGE_FIELDS) {
        const amount = usage[field];
        if (amount === undefined || amount === 0) continue;
        if (amount < 0) {
            throw new Error(`Usage "${field}" must not be negative.`);
        }
        if (field === "completion_image_tokens" && flat) continue;
        let rate = rates[pricingKey];
        if (pricingKey === "completionReasoningTokens" && rate === undefined) {
            rate = rates.completionTextTokens;
        }
        if (pricingKey === "promptImageTokens" && rate === undefined) {
            rate = rates.promptTextTokens;
        }
        if (rate === undefined) {
            unpriced.push(field);
            continue;
        }
        if (
            input.megapixels !== undefined &&
            pricingKey === "promptImageTokens"
        ) {
            notes.push(
                "megapixels applies to the output image only; prompt_image_tokens is billed as passed.",
            );
        }
        addLine(field, kind, amount, unit, rate, rate * amount);
    }

    for (const field of unpriced) {
        notes.push(`No listed rate for ${field}; that usage is not counted.`);
    }

    if (lineItems.length === 0) {
        const listed = Object.keys(rates);
        throw new Error(
            listed.length === 0
                ? `Model "${model.name}" lists no price in the catalog. Its charge is set by the provider or only known after the call.`
                : `No usage units were priced for "${model.name}". Pass at least one usage field (for example prompt_text_tokens and completion_text_tokens, or a preset such as text_short). Listed rates: ${listed.join(", ")}.`,
        );
    }

    const perCall = roundLedger(sum);
    const total = roundLedger(sum * requests);
    const adjustments = adjustmentsList(model);

    return {
        model: modelSummary(model, keyedNames),
        currency: model.pricing?.currency ?? "pollen",
        currency_note: "Listed prices in pollen; 1 pollen is 1 US dollar.",
        pricing_basis: {
            variant: sheet.variant,
            label: sheet.label,
            description: sheet.description,
        },
        line_items: lineItems,
        per_call_pollen: perCall,
        requests,
        total_pollen: total,
        free: perCall === 0,
        notes,
        variants: variantList(sheet.variants),
        adjustments,
        rounding: `Totals rounded to ${POLLEN_PRECISION} decimals of pollen, like the ledger.`,
    };
}

function modelFilterReason(model, filters) {
    if (
        filters.type &&
        filters.type !== "all" &&
        model.category !== filters.type
    ) {
        return `category is ${model.category ?? "unknown"}, not ${filters.type}`;
    }
    if (filters.quest_credit === true && model.paid_only === true) {
        return "paid-only model; Quest credit cannot pay for it";
    }
    if (
        filters.endpoint &&
        !(model.supported_endpoints ?? []).includes(filters.endpoint)
    ) {
        return `does not support ${filters.endpoint}`;
    }
    return null;
}

/** Shortest readable workload description for a response header. */
export function describeWorkload(input) {
    const usage = {};
    if (input.preset) Object.assign(usage, PRESETS[input.preset] ?? {});
    for (const [field] of USAGE_FIELDS) {
        if (input[field] !== undefined) usage[field] = input[field];
    }
    const described = { ...usage };
    if (input.megapixels !== undefined) described.megapixels = input.megapixels;
    if (input.input_images !== undefined)
        described.input_images = input.input_images;
    if (input.preset) described.preset = input.preset;
    return described;
}

/**
 * Compare model prices for the same workload, cheapest first.
 *
 * @returns {{ compared: object[], skipped: object[], unknown_models: string[], priced_count: number }}
 */
export function compareCosts(models, input = {}, options = {}) {
    const keyedNames = options.keyedNames ?? null;
    const compared = [];
    const skipped = [];
    const unknownModels = [];

    let candidates;
    if (Array.isArray(input.models) && input.models.length > 0) {
        candidates = [];
        for (const query of input.models) {
            const model = resolveModel(models, query);
            if (model) candidates.push(model);
            else unknownModels.push(query);
        }
    } else {
        candidates = models;
    }

    const seen = new Set();
    for (const model of candidates) {
        if (seen.has(model.name)) continue;
        seen.add(model.name);
        if (!Array.isArray(input.models) || input.models.length === 0) {
            const filterReason = modelFilterReason(model, input);
            if (filterReason) {
                skipped.push({ model: model.name, reason: filterReason });
                continue;
            }
        }
        try {
            const estimate = estimateCost(model, input, { keyedNames });
            compared.push({
                ...estimate.model,
                per_call_pollen: estimate.per_call_pollen,
                total_pollen: estimate.total_pollen,
                free: estimate.free,
                pricing_basis: estimate.pricing_basis.label,
                notes: estimate.notes,
            });
        } catch (error) {
            skipped.push({
                model: model.name,
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }

    compared.sort(
        (a, b) =>
            a.per_call_pollen - b.per_call_pollen ||
            a.name.localeCompare(b.name),
    );
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 25);
    return {
        compared: compared.slice(0, limit),
        skipped,
        unknown_models: unknownModels,
        priced_count: compared.length,
    };
}

/**
 * How many calls a pollen budget buys of each model for one workload.
 */
export function planBudget(models, input = {}, options = {}) {
    const budget = input.budget_pollen;
    if (
        !(typeof budget === "number" && Number.isFinite(budget) && budget > 0)
    ) {
        throw new Error(
            "budget_pollen must be a positive number of pollen (1 pollen = 1 US dollar).",
        );
    }
    const { compared, skipped, unknown_models, priced_count } = compareCosts(
        models,
        { ...input, limit: input.limit ?? 25 },
        options,
    );
    const plans = compared.map((entry) => {
        const perCall = entry.per_call_pollen;
        if (perCall === 0) {
            return {
                ...entry,
                calls_affordable: null,
                spend_pollen: 0,
                leftover_pollen: roundLedger(budget),
                note: "Free model: no listed charge for this workload.",
            };
        }
        const calls = Math.floor((budget + 1e-12) / perCall);
        const spend = roundLedger(calls * perCall);
        return {
            ...entry,
            calls_affordable: calls,
            spend_pollen: spend,
            leftover_pollen: roundLedger(Math.max(budget - spend, 0)),
        };
    });
    plans.sort((a, b) => {
        if (a.calls_affordable === null && b.calls_affordable === null)
            return a.name.localeCompare(b.name);
        if (a.calls_affordable === null) return -1;
        if (b.calls_affordable === null) return 1;
        return (
            b.calls_affordable - a.calls_affordable ||
            a.per_call_pollen - b.per_call_pollen ||
            a.name.localeCompare(b.name)
        );
    });
    return {
        budget_pollen: budget,
        plans,
        skipped,
        unknown_models,
        priced_count,
    };
}
