// x402 issuance sets this protected metadata on the parent key. Delegated
// agent credentials resolve to that same key, including its creation source.
export function isPrepaidKey(
    apiKey: { metadata?: Record<string, unknown> } | undefined,
): boolean {
    return apiKey?.metadata?.createdVia === "x402";
}

/** Prepaid keys share one holding account, so they only generate. */
export const PREPAID_KEY_REFUSAL =
    "x402 prepaid keys can only generate text, images, audio and video through gen.pollinations.ai. Sign in at https://enter.pollinations.ai and create a key there for media uploads, MCP servers, Realtime and account features.";

/** Pollinations' own apps, by App Key row id: polli CLI, Open WebUI. */
export const FIRST_PARTY_APP_KEY_IDS: readonly string[] = [
    "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0",
    "S43dqgKr3939Is9pr2Vroe9RGohvpn9i",
];

const isOurApp = (id: unknown) =>
    typeof id === "string" && FIRST_PARTY_APP_KEY_IDS.includes(id);

type AppBoundKey =
    | { byopClientKeyId?: string | null; metadata?: Record<string, unknown> }
    | undefined;

// The app a key was given to. A key created by another key names its own
// client id, so only the app it inherited counts.
export function appKeyIdOf(apiKey: AppBoundKey): string | undefined {
    const app = apiKey?.metadata?.createdByApiKeyId
        ? apiKey.metadata.originAppKeyId
        : apiKey?.byopClientKeyId;
    return typeof app === "string" ? app : undefined;
}

// A key a user gave another app at sign-in, or a key such a key created.
export function isThirdPartyAppKey(apiKey: AppBoundKey): boolean {
    const byop = apiKey?.byopClientKeyId;
    const meta = apiKey?.metadata ?? {};
    const fromApp =
        byop ||
        meta.originAppKeyId ||
        meta.createdVia === "redirect-auth" ||
        meta.originCreatedVia === "redirect-auth";
    if (!fromApp) return false;
    return !isOurApp(appKeyIdOf(apiKey)) || (byop != null && !isOurApp(byop));
}

/** Connectors and Computer act on the user's own accounts and files. */
export const APP_KEY_ACCOUNT_REFUSAL =
    "A key you gave an app at sign-in can't use Connectors or Computer, which reach your connected accounts and files. Use your own key from https://enter.pollinations.ai/keys instead.";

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
