import { isPollenPackKey, type PollenPackKey } from "@shared/pollen-packs.ts";
import { parseAppUrl } from "./return-to-app.tsx";

const isTrue = (value: unknown) => value === true || value === "true";

/**
 * Stripe's return after hosted Checkout or a redirect-based method:
 * stripe_success=true&session_id=cs_…, read so the page can confirm the
 * credit instead of trusting the flag. A buyer who left without paying
 * comes back canceled, or failed when hosted Checkout never opened.
 */
export function checkoutReturnSearch(search: Record<string, unknown>): {
    session_id?: string;
    stripe_canceled?: boolean;
    checkout_error?: "failed" | "rate_limited" | "daily_limit";
} {
    return {
        ...(isTrue(search.stripe_success) &&
        typeof search.session_id === "string" &&
        /^cs_\w+$/.test(search.session_id)
            ? { session_id: search.session_id }
            : {}),
        stripe_canceled: isTrue(search.stripe_canceled) || undefined,
        checkout_error:
            search.checkout_error === "failed" ||
            search.checkout_error === "rate_limited" ||
            search.checkout_error === "daily_limit"
                ? search.checkout_error
                : undefined,
    };
}

/** The line a page shows when the buyer is back without a purchase. */
export function checkoutNotice(search: {
    stripe_canceled?: boolean;
    checkout_error?: "failed" | "rate_limited" | "daily_limit";
}): string | undefined {
    if (search.checkout_error === "rate_limited")
        return "Too many billing sessions. Try again in a minute.";
    if (search.checkout_error === "daily_limit")
        return "This account can receive up to $50 a day. Choose a smaller amount or try again tomorrow.";
    if (search.checkout_error === "failed")
        return "Couldn’t load checkout. Choose an amount to try again.";
    if (search.stripe_canceled)
        return "Checkout was cancelled. Choose an amount to try again.";
    return undefined;
}

type TopUpSearch = ReturnType<typeof checkoutReturnSearch> & {
    pack?: PollenPackKey;
    /** The code of someone's "Top me up" link: they get the credit. */
    for?: string;
    redirect?: string;
    stripe_success?: boolean;
    stripe_billing_return?: boolean;
};

export function validateTopUpSearch(
    search: Record<string, unknown>,
): TopUpSearch {
    return {
        stripe_billing_return:
            isTrue(search.stripe_billing_return) || undefined,
        pack:
            typeof search.pack === "string" && isPollenPackKey(search.pack)
                ? search.pack
                : undefined,
        // Kept even when malformed: dropping it would show the payer's own
        // top-up page instead of "this link is switched off".
        for: search.for === undefined ? undefined : String(search.for),
        redirect: parseAppUrl(search.redirect) ?? undefined,
        stripe_success: isTrue(search.stripe_success) || undefined,
        ...checkoutReturnSearch(search),
    };
}
