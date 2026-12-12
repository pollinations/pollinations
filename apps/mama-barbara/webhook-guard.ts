import { secretEquals } from "../../shared/secret-equal.ts";

/**
 * Telegram webhook authorization.
 *
 * The comparison must be awaited: `secretEquals` is async, and an unawaited
 * promise is always truthy — a name-only "fix" of a missing await would
 * silently accept every secret token and bypass webhook auth entirely.
 * Kept in its own module (no `cloudflare:workers` imports) so the auth path
 * is testable under node:test.
 */
export async function webhookAuthorized(
    request: Request,
    expected: string,
): Promise<boolean> {
    const provided = request.headers.get("x-telegram-bot-api-secret-token");
    if (!provided) return false;
    return await secretEquals(provided, expected);
}
