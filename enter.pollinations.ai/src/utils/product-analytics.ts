import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { productPageViewSchema } from "@shared/product-analytics.ts";
import type { Context } from "hono";

export type ProductEvent =
    | "page_viewed"
    // A pollinations.ai website page, so its "/" never counts as Enter's.
    | "website_page_viewed"
    | "checkout_started"
    | "auto_top_up_enabled"
    | "auto_top_up_disabled"
    // Sign-in starts when GitHub or Google is requested and completes
    // when the session exists. Neither event carries a browser identifier.
    | "sign_in_started"
    // The provider sent the user back with a code, so they reached it and
    // approved. Starts that never reach this are lost on the provider's side;
    // returns that never reach sign_in_completed are lost on ours. Connect
    // callbacks land here too; subtract link_completed for the same provider.
    | "sign_in_returned"
    // A counted return that went to the error page instead, with Better
    // Auth's reason. Connect callbacks land here too.
    | "sign_in_failed"
    | "sign_in_completed"
    // A user row was created, so this sign-in was also a signup. Counting it
    // separates new from returning without joining the daily d1_user snapshot.
    | "signup_completed"
    | "authorize_granted"
    | "device_code_issued"
    | "device_approved"
    | "device_denied"
    | "device_token_issued"
    | "polli_harness_on"
    | "link_started"
    | "link_completed"
    // The connected identity already belongs to another Pollinations account.
    | "link_conflict";

// Signups and fulfilled payments are not recorded here: join d1_user and
// stripe_event instead.
export async function captureProductEvent(
    env: Pick<
        CloudflareBindings,
        "ENVIRONMENT" | "TINYBIRD_INGEST_URL" | "TINYBIRD_INGEST_TOKEN"
    >,
    event: ProductEvent,
    // "" for stages that happen before a user exists.
    userId: string,
    properties: {
        page?: string;
        pack_key?: string;
        // Device row ID or, on callback returns and failures only, an
        // opaque tag for one OAuth attempt. Never a code, state or token.
        flow_id?: string;
        client_id?: string;
        key_id?: string;
        harness?: string;
        referrer_host?: string;
        utm_source?: string;
        utm_medium?: string;
        utm_campaign?: string;
        country?: string;
        amount_usd?: number;
        // github, google or discord on sign-in, signup and link events.
        provider?: string;
        // signup_completed only: the private email domain (signup-domains).
        email_domain?: string;
        // sign_in_failed only: Better Auth's error code. invalid_code adds
        // the provider's own, as in invalid_code:invalid_grant.
        reason?: string;
    } = {},
): Promise<void> {
    try {
        const response = await fetch(
            getTinybirdDatasourceIngestUrl(
                env.TINYBIRD_INGEST_URL,
                "product_event",
            ),
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.TINYBIRD_INGEST_TOKEN}`,
                    "Content-Type": "application/x-ndjson",
                },
                body: JSON.stringify({
                    ...properties,
                    event,
                    user_id: userId,
                    timestamp: new Date().toISOString(),
                    environment: env.ENVIRONMENT,
                }),
                signal: AbortSignal.timeout(3000),
            },
        );
        if (!response.ok)
            console.warn("Product event ingest failed", response.status);
    } catch {
        // Best-effort analytics must never fail auth or payment fulfillment.
        console.warn("Product event ingest failed");
    }
}

/**
 * Where a sign-in or checkout was started from, read from the Referer.
 *
 * page is set only for our own routes, so the funnel divides starts by views
 * of those same pages and both sides describe one population. Our origin is
 * BETTER_AUTH_URL, the same value Better Auth uses as its baseURL, so an
 * external site whose path collides with one of ours (pollinations.ai/ vs
 * '/') is never counted as one of our pages. The Referer's own Host header is
 * not consulted: workerd omits it, which would make the check silently inert
 * in tests while passing at the edge.
 *
 * referrer_host is recorded either way. Most starts come from outside the
 * tracked routes, and without the host they are one opaque bucket.
 */
export function referringSource(
    headers: Headers | null | undefined,
    ownOrigin: string,
): { page: string; referrer_host: string } {
    const pages: readonly string[] = productPageViewSchema.shape.page.options;
    try {
        const { pathname, origin, hostname } = new URL(
            headers?.get("Referer") ?? "",
        );
        return {
            page:
                origin === ownOrigin && pages.includes(pathname)
                    ? pathname
                    : "",
            referrer_host: hostname.slice(0, 253),
        };
    } catch {
        return { page: "", referrer_host: "" };
    }
}

/**
 * The visitor's country as Cloudflare derives it from the connection
 * (CF-IPCountry: ISO 3166 alpha-2, XX unknown, T1 Tor). Only the code is
 * recorded, never the IP. Absent outside Cloudflare, e.g. in tests.
 */
export function visitorCountry(headers: Headers | null | undefined): {
    country?: string;
} {
    const country = headers?.get("cf-ipcountry");
    return country ? { country: country.slice(0, 2) } : {};
}

/** Fire-and-forget capture from a request handler. */
export function captureFromRequest(
    // biome-ignore lint/suspicious/noExplicitAny: every route shape may capture
    c: Context<any>,
    event: ProductEvent,
    userId: string,
    properties?: Parameters<typeof captureProductEvent>[3],
): void {
    c.executionCtx.waitUntil(
        captureProductEvent(c.env, event, userId, {
            ...visitorCountry(c.req.raw.headers),
            ...properties,
        }),
    );
}
