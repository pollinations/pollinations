import { roundPollenLedgerAmount } from "../billing/precision.ts";
import type { SafetyFeature } from "../schemas/safety.ts";

export const SAFETY_MAX_TEXT_CHARS = 50_000;
const CHARACTERS_PER_UNIT = 1_000;

// https://aws.amazon.com/bedrock/pricing/ — Guardrails rates per 1,000 text units
// divided by 1,000. Gen uses us-east-1. MISCONDUCT uses the inline content filter.
const policies = [
    {
        id: "sensitive",
        features: ["privacy", "secrets"],
        rate: 0.0001,
    },
    {
        id: "content",
        features: ["sexual", "violence"],
        rate: 0.00015,
    },
    {
        id: "attack",
        features: ["shield"],
        rate: 0.00008,
    },
    {
        id: "misconduct",
        features: ["shield"],
        rate: 0.00007,
    },
] as const;
type Policy = (typeof policies)[number]["id"];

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

export function priceSafetyScan(
    features: readonly SafetyFeature[],
    characters: number,
    usage?: Partial<Record<Policy, number>>,
) {
    const limit = Math.ceil(
        Math.min(characters, SAFETY_MAX_TEXT_CHARS) / CHARACTERS_PER_UNIT,
    );
    const units: Record<string, number> = {};
    const costs: Record<string, number> = {};
    let total = 0;
    let cost = 0;
    for (const policy of policies) {
        if (!policy.features.some((feature) => features.includes(feature)))
            continue;
        const id = `safety.${policy.id}.v1`;
        // Without usage from the provider, bill the characters sent.
        const count = usage?.[policy.id] ?? limit;
        if (!Number.isSafeInteger(count) || count <= 0) continue;
        units[id] = count;
        costs[id] = roundPollenLedgerAmount(count * policy.rate);
        cost += costs[id];
        total += Math.min(count, limit) * policy.rate;
    }
    return {
        units,
        costs,
        cost: roundPollenLedgerAmount(cost),
        price: roundPollenLedgerAmount(total),
    };
}
