import { roundPollenLedgerAmount } from "../billing/precision.ts";
import type { CommunityEndpointModality } from "../community-endpoints.ts";
import type { SafetyFeature } from "../schemas/safety.ts";
import { type PublicPriceInfo, publicPriceInfo } from "./public-pricing.ts";

export const SAFETY_MAX_TEXT_CHARS = 50_000;
const CHARACTERS_PER_UNIT = 1_000;

/**
 * Modalities whose request routes apply the publisher-selected prompt scan.
 * Embeddings and transcriptions are the exceptions: the gen routes for those
 * modalities never scan (the embeddings input flows to the upstream raw and a
 * transcription's input is audio), so a selection there would be a silent
 * no-op and the catalog's advertised scan rate could never apply. Registration
 * rejects the selection instead of storing an unenforced promise.
 */
const SCANNABLE_SAFETY_MODALITIES: readonly string[] = [
    "text",
    "image",
    "video",
    "speech",
];

export function scansPromptSafety(
    modality: CommunityEndpointModality,
): boolean {
    return SCANNABLE_SAFETY_MODALITIES.includes(modality);
}

// https://aws.amazon.com/bedrock/pricing/ — Guardrails rates per 1,000 text units
// divided by 1,000. Gen uses us-east-1. MISCONDUCT uses the inline content filter.
const policies = [
    {
        id: "sensitive",
        label: "Personal data and secrets",
        features: ["privacy", "secrets"],
        rate: 0.0001,
    },
    {
        id: "content",
        label: "Sexual content, violence and hate",
        features: ["sexual", "violence"],
        rate: 0.00015,
    },
    {
        id: "attack",
        label: "Prompt attack detection",
        features: ["shield"],
        rate: 0.00008,
    },
    {
        id: "misconduct",
        label: "Misconduct detection (part of Shield)",
        features: ["shield"],
        rate: 0.00007,
    },
] as const;
type Policy = (typeof policies)[number]["id"];
export type ScanUnits = Partial<Record<Policy, number | undefined>>;

type Listing = {
    communityEndpoint?: {
        requiredSafetyFeatures?: readonly SafetyFeature[] | null;
    };
};

export function publisherSafetyFeatures(
    model?: Listing & { fallbackEntries?: readonly Listing[] },
): SafetyFeature[] {
    const listings = [model, ...(model?.fallbackEntries ?? [])];
    const selected = listings.flatMap(
        (entry) => entry?.communityEndpoint?.requiredSafetyFeatures ?? [],
    );
    return [...new Set(selected)];
}

export function pricePublisherScan(
    features: readonly SafetyFeature[],
    characters: number,
    usage?: ScanUnits,
) {
    const limit = Math.ceil(
        Math.min(characters, SAFETY_MAX_TEXT_CHARS) / CHARACTERS_PER_UNIT,
    );
    const rates: PublicPriceInfo[] = [];
    const units: Record<string, number> = {};
    const costs: Record<string, number> = {};
    let total = 0;
    let cost = 0;
    for (const policy of policies) {
        if (!policy.features.some((feature) => features.includes(feature)))
            continue;
        const id = `safety.${policy.id}.v1`;
        const reported = usage ? (usage[policy.id] ?? 0) : limit;
        const count =
            Number.isSafeInteger(reported) && reported > 0 ? reported : 0;
        rates.push(
            publicPriceInfo({
                id,
                kind: "safety",
                description: policy.label,
                unit: "text_unit",
                unitCost: policy.rate,
                publicPricing: {
                    label: policy.label,
                    quantity: 1,
                    unit: "text unit",
                    suffix: "Up to 1,000 scanned characters, rounded up",
                },
            }),
        );
        if (count) {
            units[id] = count;
            costs[id] = roundPollenLedgerAmount(count * policy.rate);
            cost += costs[id];
            total += Math.min(count, limit) * policy.rate;
        }
    }
    return {
        rates,
        units,
        costs,
        cost: roundPollenLedgerAmount(cost),
        price: roundPollenLedgerAmount(total),
    };
}
