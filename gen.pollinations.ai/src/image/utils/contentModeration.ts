import { isAccountLevelBlock } from "@shared/error.ts";

export { isAccountLevelBlock, providerErrorText } from "@shared/error.ts";

/**
 * Content-policy detection for upstream generation providers.
 *
 * Providers (Alibaba DashScope, Replicate, Vertex AI Gemini, Azure Content
 * Safety) reject disallowed prompts, input images, or generated outputs with
 * their own moderation messages. These are CLIENT errors — the request content
 * is the problem and retrying the same thing won't help — so they must surface
 * as a 4xx, never a 5xx. Labeling them 5xx pollutes model-health stats and
 * trips false "degraded"/"off" alarms on low-traffic premium models.
 *
 * We return 422 (Unprocessable Entity): the request was well-formed but its
 * content cannot be processed. It is paired with a stable
 * `content_policy_violation` error code so API clients and the model-monitor
 * can detect this case unambiguously rather than guessing from the message.
 */
export const CONTENT_POLICY_STATUS = 422;
export const CONTENT_POLICY_ERROR_CODE = "content_policy_violation";

// Substrings (matched case-insensitively) drawn from real upstream rejection
// messages. Kept deliberately specific to moderation wording so genuine backend
// failures are never swept in.
const MODERATION_PATTERNS = [
    "green net", // Alibaba DashScope "Green net check failed ..."
    "inappropriate", // "... may contain inappropriate content"
    "content filter",
    "content management policy", // Azure OpenAI prompt refusal
    "content polic", // "Content policy violation ..." (Vertex AI)
    "content_policy_violation", // OpenAI-compatible error codes
    "contentmoderation", // Replicate "ContentModerationError" (one word —
    // deliberately NOT bare "moderation", which would also match infra
    // failures like "moderation service unavailable" and hide a real 5xx)
    "flagged", // Replicate "Content flagged for ...", "flagged as sensitive"
    "illegal material",
    "unsafe content", // Azure Content Safety "contains unsafe content"
    "moderation_blocked", // OpenAI GPT Image error code
    "nsfw", // Replicate Qwen Image Edit "... contained NSFW content ..."
    "content_safety_violation", // Azure MAI image 400 body "code":"content_safety_violation"
    "prohibited_content", // Gemini/OpenRouter text rejection
    "i can't help with that request.", // xAI explicit refusal, not generic permission-denied
    "output audio may be related to copyright restrictions", // Seedance
];

// Azure and OpenAI GPT Image. The sentence must end there: "... safety system
// being unavailable" is an outage.
const SAFETY_SYSTEM_REFUSAL =
    /request was rejected (?:by the|as a result of our) safety system\s*(?:[.;]|$)/;

/** True when an upstream error message indicates a content-policy rejection. */
export function isContentPolicyViolation(
    message: string | null | undefined,
): boolean {
    if (!message) return false;
    if (isAccountLevelBlock(message)) return false;
    const lower = message.toLowerCase();
    // Azure's refusal code can arrive without a message. The metadata
    // field content_filter_results alone says nothing about refusal.
    return (
        /(?:^|; )content_?filter(?:; |$)|"code"\s*:\s*"content_?filter"/.test(
            lower,
        ) ||
        SAFETY_SYSTEM_REFUSAL.test(lower) ||
        MODERATION_PATTERNS.some((pattern) => lower.includes(pattern))
    );
}

/**
 * Returns the first candidate message that is a content-policy violation, or
 * undefined if none are. Used at the error funnel to check every place a
 * provider might surface the reason (parsed response body AND error.message),
 * so a generic body can't shadow moderation wording in the message.
 */
export function firstContentPolicyMessage(
    messages: Array<string | null | undefined>,
): string | undefined {
    return messages.find((message): message is string =>
        isContentPolicyViolation(message),
    );
}

/**
 * Build a clear, user-facing explanation, preserving the provider's reason so
 * the caller knows what to change.
 */
export function contentPolicyMessage(rawMessage: string): string {
    const base =
        "Your request was rejected by content moderation. The prompt, input, or generated content was flagged as disallowed — adjust your input and try again.";
    const detail = rawMessage?.trim();
    return detail ? `${base} (Reason: ${detail})` : base;
}
