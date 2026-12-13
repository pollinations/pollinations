// x402 issuance sets this protected metadata on the parent key. Delegated
// agent credentials resolve to that same key, including its creation source.
export function isPrepaidKey(
    apiKey: { metadata?: Record<string, unknown> } | undefined,
): boolean {
    return apiKey?.metadata?.createdVia === "x402";
}

/** Prepaid keys share one holding account, so they get none of its workspace. */
export const PREPAID_KEY_REFUSAL =
    "Prepaid keys can only generate. Sign in at https://enter.pollinations.ai and create a key there for account, media and workspace features.";

export function parseMetadata(
    raw: string | null | undefined,
): Record<string, unknown> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {};
    } catch {
        return {};
    }
}

export function getRedirectUris(meta: Record<string, unknown>): string[] {
    const list = meta.redirectUris;
    return Array.isArray(list)
        ? list.filter(
              (value): value is string =>
                  typeof value === "string" && value.length > 0,
          )
        : [];
}
