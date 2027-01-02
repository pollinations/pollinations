const CHAT_COMPLETION_FAILURE =
    "Chat Completions provider failed to complete the response";

export function extractProviderErrorMessage(details: unknown): string | null {
    if (typeof details === "string") return details.trim() || null;
    if (!details || typeof details !== "object") return null;

    const { error, message } = details as {
        error?: unknown;
        message?: unknown;
    };
    // A string error may be only a code, so a message beside it comes first.
    const candidates =
        typeof error === "string"
            ? [message, error]
            : [(error as { message?: unknown } | undefined)?.message, message];
    for (const candidate of candidates) {
        const text = typeof candidate === "string" ? candidate.trim() : "";
        if (text) return text;
    }
    return null;
}

export function chatCompletionChoiceError(
    completion: unknown,
    fallback = CHAT_COMPLETION_FAILURE,
): string | undefined {
    if (!completion || typeof completion !== "object") return undefined;
    const { choices } = completion as { choices?: unknown };
    if (!Array.isArray(choices)) return undefined;
    const failed = choices.find(
        (choice) => choice?.finish_reason === "error" || choice?.error,
    );
    return failed
        ? (extractProviderErrorMessage(failed.error) ?? fallback)
        : undefined;
}
