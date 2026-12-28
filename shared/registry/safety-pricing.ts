import { roundPollenLedgerAmount } from "../billing/precision.ts";
import type { SafetyFeature } from "../schemas/safety.ts";
import type { ModelDefinition } from "./registry.ts";

export const SAFETY_MAX_TEXT_CHARS = 50_000;
const CHARACTERS_PER_UNIT = 1_000;

// https://aws.amazon.com/bedrock/pricing/ — Guardrails rates per 1,000 text units
// divided by 1,000. Gen uses us-east-1. MISCONDUCT uses the inline content filter.
export const CONTENT_POLICY = {
    id: "content",
    features: ["sexual", "violence"],
    rate: 0.00015,
} as const;

const policies = [
    {
        id: "sensitive",
        features: ["privacy", "secrets"],
        rate: 0.0001,
    },
    CONTENT_POLICY,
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

function safetyTextUnits(characters: number) {
    return Math.ceil(
        Math.min(characters, SAFETY_MAX_TEXT_CHARS) / CHARACTERS_PER_UNIT,
    );
}

export function priceSafetyScan(
    features: readonly SafetyFeature[],
    characters: number,
    usage?: Partial<Record<Policy, number>>,
) {
    const limit = safetyTextUnits(characters);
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

// The shared guardrail may run sensitive-information filters too. Track
// their cost, but bill only content units up to the per-input scan limit.
export function guardrailReceipt(
    characters: number,
    content: number,
    sensitive = 0,
) {
    return {
        contentUnits: Math.min(content, safetyTextUnits(characters)),
        cost: priceSafetyScan(
            [...CONTENT_POLICY.features, "privacy"],
            characters,
            { content, sensitive },
        ).cost,
    };
}

// This route calls ApplyGuardrail directly, outside the chat model registry.
export const GUARDRAILS_MODEL = "amazon/bedrock-guardrails";
export const GUARDRAILS_DEFINITION: ModelDefinition = {
    supportedParameters: [],
    supportedEndpoints: ["/v1/moderations"],
    aliases: ["guardrails"],
    provider: "aws",
    publisher: "Amazon",
    category: "safety",
    addedDate: new Date("2026-12-21").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {},
    billing: {
        priceFromUsage: true,
        resolveTotalCost: (_, input) => input?.guardrail?.cost,
        adjustments: [
            {
                id: "safety.content.v1",
                description:
                    "Content filtering per started 1,000 characters of each input.",
                kind: "content_filter",
                unit: "text_unit",
                unitCost: CONTENT_POLICY.rate,
                publicPricing: {
                    label: "Content filtering",
                    quantity: 1,
                    unit: "1,000 characters",
                },
                countUnits: (_, input) => input?.guardrail?.contentUnits ?? 0,
            },
        ],
    },
    title: "Bedrock Guardrails",
    description:
        "Checks prompts before a model runs. Can also score harmful text, with paid balance only.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsStreaming: false,
    isSpecialized: true,
};
