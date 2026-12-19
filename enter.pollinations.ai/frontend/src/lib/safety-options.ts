import {
    priceSafetyScan,
    SAFETY_MAX_TEXT_CHARS,
} from "@shared/registry/safety-pricing.ts";
import type { SafetyFeature } from "@shared/schemas/safety.ts";

// Category meanings follow the Amazon Bedrock Guardrails filters each check uses.
export const SAFETY_OPTIONS: Record<
    SafetyFeature,
    { name: string; label: string; description: string }
> = {
    privacy: {
        name: "Personal data",
        label: "Redact personal data",
        description:
            "Replaces detected names, emails, phone numbers, addresses, IP addresses, ages, URLs and usernames with placeholders such as {EMAIL}. The request continues unless another check blocks it.",
    },
    secrets: {
        name: "Secrets",
        label: "Block secrets",
        description:
            "Blocks prompts with detected passwords, AWS and Pollinations keys, payment card details, PINs, or US bank account and routing numbers.",
    },
    sexual: {
        name: "Sexual",
        label: "Block sexual content",
        description:
            "Blocks prompts that show sexual interest, activity or arousal, directly or indirectly. Can also catch non-explicit talk about sex.",
    },
    violence: {
        name: "Violence & hate",
        label: "Block violence, hate & insults",
        description:
            "Blocks threats or glorified harm, attacks on people for who they are, and bullying or mocking. Can also catch fictional violence.",
    },
    shield: {
        name: "Prompt attacks",
        label: "Block prompt attacks",
        description:
            "Blocks jailbreaks, attempts to override the app’s instructions, and requests for help with crime, harm or fraud.",
    },
};

/** Checks in one group run in one scan, so one or both cost the same. */
export const SAFETY_GROUPS: {
    title: string;
    summary: string;
    features: SafetyFeature[];
}[] = [
    {
        title: "Private data",
        summary:
            "Redacts detected personal data or blocks prompts containing secrets. One or both checks cost the same.",
        features: ["privacy", "secrets"],
    },
    {
        title: "Harmful content",
        summary:
            "Checks for sexual content, violence, hate and insults. One or both checks cost the same.",
        features: ["sexual", "violence"],
    },
    {
        title: "Prompt attacks",
        summary:
            "Checks for attempts to override instructions and requests for help with crime, harm or fraud.",
        features: ["shield"],
    },
];

// A scan is capped below a million characters, so price 1,000 and scale.
export const safetyPrice = (features: readonly SafetyFeature[]) =>
    priceSafetyScan(features, 1000).price * 1000;

/** What a set of checks costs per million characters, e.g. "$0.30". */
export const formatSafetyPrice = (features: readonly SafetyFeature[]) =>
    `$${safetyPrice(features).toFixed(2)}`;

export const safetyNames = (features: readonly SafetyFeature[]) =>
    features.map((feature) => SAFETY_OPTIONS[feature]?.name ?? feature);

/** The highest fee for these checks on one request: scans stop at 50,000 characters. */
export const formatSafetyMax = (features: readonly SafetyFeature[]) =>
    `$${Number(priceSafetyScan(features, SAFETY_MAX_TEXT_CHARS).price.toFixed(4))}`;
