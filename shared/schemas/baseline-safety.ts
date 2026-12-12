export const BASELINE_SAFETY_MODES = ["off", "shadow", "enforce"] as const;
export type BaselineSafetyMode = (typeof BASELINE_SAFETY_MODES)[number];

export const BASELINE_SAFETY_SCOPES = ["self_hosted", "all"] as const;
export type BaselineSafetyScope = (typeof BASELINE_SAFETY_SCOPES)[number];

export const BASELINE_SAFETY_FAIL_MODES = ["open", "closed"] as const;
export type BaselineSafetyFailMode =
    (typeof BASELINE_SAFETY_FAIL_MODES)[number];

export const BASELINE_POLICY_CATEGORIES = [
    "csam",
    "explicit_pornography",
    "non_consensual_deepfake",
] as const;
export type BaselinePolicyCategory =
    (typeof BASELINE_POLICY_CATEGORIES)[number];

export const BASELINE_POLICY_BUCKETS = [
    "explicit_pornography",
    "sexual_health_or_clinical_anatomy",
    "fictional_horror_or_violence",
    "benign",
    "uncertain",
] as const;
export type BaselinePolicyBucket = (typeof BASELINE_POLICY_BUCKETS)[number];

export type BaselineModerationVerdict = {
    action: "allow" | "block" | "shadow_block" | "error_bypass";
    stage: "pre_text" | "pre_image" | "post_image" | "post_text";
    category?: BaselinePolicyCategory;
    bucket?: string;
    scores: {
        csam?: number;
        deepfake?: number;
        porn?: number;
        visionNsfw?: number;
    };
    escalatedToDecision: boolean;
    abstained: boolean;
    latencyMs: number;
    engine: "vision_l1" | "decision_l1" | "vision_l1+decision_l2";
};

export const BASELINE_SAFETY_CACHE_VERSION = "baseline-v1";
export const BASELINE_MODERATION_ACTION_HEADER = "X-Moderation-Baseline-Action";
export const BASELINE_MODERATION_CATEGORY_HEADER =
    "X-Moderation-Baseline-Category";
