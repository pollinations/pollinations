import type { SafetyFeature } from "@shared/schemas/safety.ts";

export const SAFETY_OPTIONS: Record<
    SafetyFeature,
    { label: string; description: string }
> = {
    privacy: {
        label: "Redact personal data",
        description: "Redact detected personal information from prompts.",
    },
    secrets: {
        label: "Block secrets",
        description:
            "Block prompts containing detected credentials or financial details.",
    },
    sexual: {
        label: "Filter sexual themes",
        description:
            "Block prompts flagged for sexual content, which can include non-explicit discussions of sexuality.",
    },
    violence: {
        label: "Filter violence, hate & insults",
        description:
            "Block prompts flagged for violence, hate, or insults. This can include fictional violence.",
    },
    shield: {
        label: "Block prompt attacks",
        description: "Block prompts flagged for prompt attacks or misconduct.",
    },
};
