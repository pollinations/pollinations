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

// The polli CLI's app key: its sign-in keys work for the account owner.
const OWNER_APP_KEY_IDS = ["jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0"];

/**
 * The app a key works for, or undefined for the owner's own keys: the app of
 * the sign-in key that created it, else the app key a user signed in with,
 * else the web redirect host of an app without one. Hostless sign-ins
 * (device flow, app-scheme redirects) share "@device", which no host can
 * be. Inherited apps come first, so a key can't pick another app.
 */
export function signInApp(
    apiKey:
        | {
              byopClientKeyId?: string | null;
              metadata?: Record<string, unknown> | null;
          }
        | undefined,
): string | undefined {
    const metadata = apiKey?.metadata ?? {};
    const app =
        stringValue(metadata.signInApp) ??
        stringValue(metadata.originAppKeyId) ??
        apiKey?.byopClientKeyId ??
        (metadata.createdVia === "redirect-auth"
            ? (stringValue(URL.parse(String(metadata.redirectOrigin))?.host) ??
              "@device")
            : undefined);
    return app && !OWNER_APP_KEY_IDS.includes(app) ? app : undefined;
}

/** The app a key was created for, independent of sign-in metadata. */
export function appKeyIdOf(
    apiKey:
        | {
              byopClientKeyId?: string | null;
              metadata?: Record<string, unknown> | null;
          }
        | undefined,
): string | undefined {
    return (
        apiKey?.byopClientKeyId ?? stringValue(apiKey?.metadata?.originAppKeyId)
    );
}

function stringValue(value: unknown): string | undefined {
    return typeof value === "string" && value ? value : undefined;
}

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
