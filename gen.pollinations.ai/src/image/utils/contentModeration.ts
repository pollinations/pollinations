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
    "content polic", // "Content policy violation ..." (Vertex AI)
    "content_policy_violation", // OpenAI-compatible error codes
    "contentmoderation", // Replicate "ContentModerationError" (one word —
    // deliberately NOT bare "moderation", which would also match infra
    // failures like "moderation service unavailable" and hide a real 5xx)
    "flagged", // Replicate "Content flagged for ...", "flagged as sensitive"
    "illegal material",
    "unsafe content", // Azure Content Safety "contains unsafe content"
    "nsfw", // Replicate Qwen Image Edit "... contained NSFW content ..."
    "content_safety_violation", // Azure MAI image 400 body "code":"content_safety_violation"
    "prohibited_content", // Gemini/OpenRouter text rejection
    "i can't help with that request.", // xAI explicit refusal, not generic permission-denied
    "output audio may be related to copyright restrictions", // Seedance
];

// Provider-side blocks that quote content-policy wording but are NOT about this
// request. Azure suspends the whole deployment (our account) after aggregate
// abuse, and every prompt then fails identically until Azure lifts it. The
// message says "content policy", so the patterns above would match it — these
// take precedence so an outage stays a 5xx instead of telling each caller to
// "adjust your input".
const ACCOUNT_BLOCK_PATTERNS = [
    "your resource has been temporarily blocked", // Azure OpenAI deployment block
];

/**
 * True when the provider blocked our account/deployment, not the user's input.
 *
 * Exported so the GPT Image endpoint failover can retry on another region: the
 * block is per-resource, so a sibling deployment still serves. A genuine content
 * rejection must NOT be retried — every region would refuse the same prompt.
 */
export function isAccountLevelBlock(
    message: string | null | undefined,
): boolean {
    if (!message) return false;
    const lower = message.toLowerCase();
    return ACCOUNT_BLOCK_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** True when an upstream error message indicates a content-policy rejection. */
export function isContentPolicyViolation(
    message: string | null | undefined,
): boolean {
    if (!message) return false;
    if (isAccountLevelBlock(message)) return false;
    const lower = message.toLowerCase();
    return MODERATION_PATTERNS.some((pattern) => lower.includes(pattern));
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

/** Error-body fields a provider might surface its reason in, in scan order. */
const ERROR_BODY_KEYS = [
    "error",
    "details",
    "detail",
    "message",
    "msg",
    "code",
    "type",
] as const;

/**
 * Maximum nesting walked in a provider error body. Real bodies nest a handful
 * of levels; a hostile or degenerate publisher can reach thousands of levels
 * inside a ~30 KiB payload (passing every byte cap), which must not crash the
 * fallback and settlement funnel — the caller would lose the provider's status
 * and the already-billed usage instead of a clean classification.
 */
const MAX_ERROR_BODY_DEPTH = 64;

/** Inspect error fields, not echoed prompts or inputs; keep the public body untouched. */
export function providerErrorText(
    body: string | null | undefined,
): string | undefined {
    if (!body) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return body;
    }
    // Walk iteratively with the depth cap above — the recursive form built a
    // call frame per nesting level and died with a RangeError on deep bodies.
    // A queue (shift-at-front) preserves the original depth-first,
    // key-order document order the recursive version produced.
    const messages: string[] = [];
    const queue: Array<{ value: unknown; depth: number }> = [
        { value: parsed, depth: 0 },
    ];
    let head = 0;
    while (head < queue.length) {
        const entry = queue[head++];
        const { value, depth } = entry;
        if (depth > MAX_ERROR_BODY_DEPTH) continue;
        if (typeof value === "string") {
            messages.push(value);
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                queue.push({ value: item, depth: depth + 1 });
            }
            continue;
        }
        if (!value || typeof value !== "object") continue;
        const error = value as Record<string, unknown>;
        for (const key of ERROR_BODY_KEYS) {
            queue.push({ value: error[key], depth: depth + 1 });
        }
    }
    return messages.join("; ") || undefined;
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
