import { AUTO_TOP_UP_THRESHOLD_POLLEN } from "@shared/billing/auto-top-up.ts";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import { PURCHASED_SQL } from "@shared/billing/quest-purchases.ts";
import { getPollenPackByKey } from "@shared/pollen-packs.ts";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type Stripe from "stripe";
import type { Env } from "../env.ts";
import { alertReversedRefund } from "../services/account-notices.ts";
import { createStripeClient, verifyWebhookSignature } from "../utils/stripe.ts";
import { METADATA_USER_ID } from "../utils/stripe-billing/constants.ts";
import { getStripeId } from "../utils/stripe-billing/customer.ts";
import {
    creditAutoTopUpInvoice,
    markAutoTopUpInvoiceFailed,
    saveCheckoutCardAsDefault,
} from "../utils/stripe-billing/index.ts";
import { recordStripeCardFingerprintAttempt } from "../utils/stripe-card-gate.ts";

interface StripeEventData {
    eventType: string;
    eventId: string;
    sessionId: string;
    userId: string;
    amountCents: number;
    currency: string;
    paymentStatus: string;
    paymentMethod: string;
    paymentMethodRaw?: string;
    paymentMethodWallet?: string;
    paymentMethodsOffered?: string;
    presentmentCurrency?: string;
    presentmentAmount?: number;
    cardCountry?: string;
    cardBrand?: string;
    cardNetwork?: string;
    riskLevel?: string;
    riskScore?: number;
    customerEmail: string;
    livemode: boolean;
    payload: Stripe.Event;
}

type ChargeSnapshot = {
    paymentMethod: string;
    paymentMethodRaw: string;
    paymentMethodWallet: string;
    cardCountry: string;
    cardBrand: string;
    cardNetwork: string;
    cardFingerprint: string;
    riskLevel: string;
    riskScore: number;
};

const EMPTY_CHARGE_SNAPSHOT: ChargeSnapshot = {
    paymentMethod: "unknown",
    paymentMethodRaw: "",
    paymentMethodWallet: "",
    cardCountry: "",
    cardBrand: "",
    cardNetwork: "",
    cardFingerprint: "",
    riskLevel: "",
    riskScore: 0,
};

/**
 * Read every observability field we want from a Charge:
 * - normalized payment method (wallet name when card+wallet, else raw type)
 * - card-issuer country / brand / network (when the charge is a card)
 * - Stripe Radar's outcome.risk_level + risk_score (any payment method)
 */
function snapshotFromCharge(
    charge: Stripe.Charge | null | undefined,
): ChargeSnapshot {
    if (!charge) return EMPTY_CHARGE_SNAPSHOT;

    const details = charge.payment_method_details;
    const raw = details?.type ?? "";
    const wallet =
        raw === "card" && details?.card?.wallet?.type
            ? details.card.wallet.type
            : "";
    const card = details?.card;
    const outcome = charge.outcome;

    return {
        paymentMethod: wallet || raw || "unknown",
        paymentMethodRaw: raw,
        paymentMethodWallet: wallet,
        cardCountry: card?.country ?? "",
        cardBrand: card?.brand ?? "",
        cardNetwork: card?.network ?? "",
        cardFingerprint: card?.fingerprint ?? "",
        riskLevel: outcome?.risk_level ?? "",
        riskScore: outcome?.risk_score ?? 0,
    };
}

function readUserIdFromMetadata(
    metadata: Stripe.Metadata | null | undefined,
): string {
    return metadata?.userId || metadata?.pollinations_user_id || "";
}

async function recordCardFingerprintFromCharge({
    env,
    event,
    charge,
    snapshot,
    fallbackUserId = "",
}: {
    env: CloudflareBindings;
    event: Stripe.Event;
    charge: Stripe.Charge | null | undefined;
    snapshot: ChargeSnapshot;
    fallbackUserId?: string;
}): Promise<void> {
    if (!charge || !snapshot.cardFingerprint) return;
    const userId = readUserIdFromMetadata(charge.metadata) || fallbackUserId;

    try {
        await recordStripeCardFingerprintAttempt(env.DB, {
            eventId: event.id,
            userId,
            cardFingerprint: snapshot.cardFingerprint,
            createdAt: event.created ? event.created * 1000 : Date.now(),
        });
    } catch {
        console.error(
            `Failed to record Stripe card fingerprint for event ${event.id}`,
        );
    }
}

/**
 * Retrieve the latest Charge on a PaymentIntent so we can read
 * payment_method_details + card.country (only present on Charge, not on PI).
 * `latest_charge` is returned as an ID string without `expand`; we expand it.
 *
 * Used by the two analytics-only event handlers — payment_intent.succeeded
 * (for dashboards that join checkout sessions to the PI for the real method)
 * and payment_intent.payment_failed (for card_country on declines, since
 * Stripe doesn't fire charge.succeeded on failure). Never called on the
 * credit-grant path (checkout.session.completed), which stays a pure D1 write.
 */
async function fetchChargeForPaymentIntent(
    stripe: Stripe,
    paymentIntentId: string | Stripe.PaymentIntent | null | undefined,
): Promise<Stripe.Charge | null> {
    if (!paymentIntentId) return null;
    const piId =
        typeof paymentIntentId === "string"
            ? paymentIntentId
            : paymentIntentId.id;
    if (!piId) return null;

    try {
        const pi = await stripe.paymentIntents.retrieve(piId, {
            expand: ["latest_charge"],
        });
        const lc = pi.latest_charge;
        if (lc && typeof lc !== "string") return lc;
        return null;
    } catch {
        console.error(
            `Failed to retrieve PaymentIntent ${piId} for payment method details`,
        );
        return null;
    }
}

function readPresentment(session: Stripe.Checkout.Session): {
    presentmentCurrency: string;
    presentmentAmount: number;
} {
    const details = (
        session as unknown as {
            presentment_details?: {
                presentment_currency?: string | null;
                presentment_amount?: number | null;
            };
        }
    ).presentment_details;
    return {
        presentmentCurrency: details?.presentment_currency ?? "",
        presentmentAmount: details?.presentment_amount ?? 0,
    };
}

type CheckoutSessionResult = {
    success: boolean;
    message: string;
    pollenCredited?: number;
    duplicate?: boolean;
    presentmentCurrency?: string;
    presentmentAmount?: number;
};

function isUniqueConstraintError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("UNIQUE constraint failed");
}

async function creditCheckoutSessionOnce({
    env,
    event,
    session,
    userId,
    creditsToAdd,
}: {
    env: CloudflareBindings;
    event: Stripe.Event;
    session: Stripe.Checkout.Session;
    userId: string;
    creditsToAdd: number;
}): Promise<{ credited: boolean }> {
    const createdAt = Date.now();

    try {
        const [, updateResult] = await env.DB.batch([
            env.DB.prepare(
                `INSERT INTO stripe_checkout_credits (
                    session_id,
                    event_id,
                    event_type,
                    user_id,
                    pollen_credited,
                    created_at
                ) VALUES (?, ?, ?, ?, ?, ?)`,
            ).bind(
                session.id,
                event.id,
                event.type,
                userId,
                creditsToAdd,
                createdAt,
            ),
            env.DB.prepare(
                `UPDATE user
                SET pack_balance = ROUND(
                    COALESCE(pack_balance, 0) + ?,
                    ${POLLEN_BILLING_PRECISION}
                ),
                last_pack_pollen = ?,
                -- Leave unchecked accounts eligible for later domain sweeps.
                quest_hold_lifted_by_purchase = CASE WHEN quest_pollen_restricted = 1
                    THEN 1 ELSE quest_hold_lifted_by_purchase END,
                quest_pollen_restricted = CASE WHEN quest_pollen_restricted = 1
                    THEN 0 ELSE quest_pollen_restricted END,
                low_balance_notified_at = NULL
                WHERE id = ?`,
            ).bind(creditsToAdd, creditsToAdd, userId),
        ]);

        if ((updateResult.meta.changes ?? 0) !== 1) {
            throw new Error(
                `Stripe checkout credit failed to update user ${userId} for session ${session.id}`,
            );
        }

        return { credited: true };
    } catch (error) {
        if (isUniqueConstraintError(error)) {
            return { credited: false };
        }
        throw error;
    }
}

// A refund arriving before fulfillment should only retry for a checkout
// the purchase webhook would actually credit.
async function readCheckoutPurchase(
    db: D1Database,
    session: Stripe.Checkout.Session,
) {
    const { userId, packKey } = session.metadata ?? {};
    if (!userId) return { message: "Missing required metadata" };
    if (Math.round((session.amount_subtotal ?? 0) / 100) <= 0)
        return { message: "Invalid payment amount" };
    const pack = packKey ? getPollenPackByKey(packKey) : undefined;
    if (!pack) return { message: "Missing or invalid pack metadata" };
    const user = await db
        .prepare("SELECT 1 FROM user WHERE id = ?")
        .bind(userId)
        .first();
    if (!user) return { message: "User not found" };
    return { userId, pack };
}

async function reverseCheckoutRefund(
    db: D1Database,
    stripe: Stripe,
    refund: Stripe.Refund,
) {
    // An old refund can receive a new status change or be replayed after launch.
    const cutoff = await db
        .prepare("SELECT starts_at FROM stripe_refund_cutoff")
        .first<number>("starts_at");
    if (cutoff == null) throw new Error("Missing Stripe refund cutoff");
    if (refund.created < cutoff) return;

    const intent = getStripeId(refund.payment_intent);
    if (!intent) {
        console.warn("Refund without a payment intent needs review", refund.id);
        return;
    }

    const {
        data: [session],
    } = await stripe.checkout.sessions.list({
        payment_intent: intent,
        limit: 1,
    });
    // Compare the entire payment, including fees and tax. Only the original
    // USD credit in D1 belongs in the wallet calculation.
    if (
        session?.mode !== "payment" ||
        session.amount_total !== refund.amount ||
        session.currency !== refund.currency
    ) {
        console.warn("Partial or non-checkout refund needs review", refund.id);
        return;
    }

    // A delayed or retried event keeps its old status. Take the credit only if
    // the buyer's money is still going back.
    const current = await stripe.refunds.retrieve(refund.id);
    if (current.status !== "succeeded") return;

    // D1 serializes batches. Both writes see the same unrefunded purchase,
    // even if two deliveries race. Keep the session key to block re-credit.
    const remaining = `ROUND(COALESCE(pack_balance, 0) - purchase.pollen_credited, ${POLLEN_BILLING_PRECISION})`;
    const [debit] = await db.batch([
        db
            .prepare(
                `UPDATE user
                 SET pack_balance = ${remaining},
                     auto_top_up_enabled = CASE WHEN ${remaining} <= ${AUTO_TOP_UP_THRESHOLD_POLLEN}
                         THEN 0 ELSE auto_top_up_enabled END
                 FROM stripe_checkout_credits AS purchase
                 WHERE purchase.session_id = ? AND purchase.refund_id IS NULL
                   AND user.id = purchase.user_id`,
            )
            .bind(session.id),
        db
            .prepare(
                `UPDATE stripe_checkout_credits SET refund_id = ?
                 WHERE session_id = ? AND refund_id IS NULL`,
            )
            .bind(refund.id, session.id),
        // Only a freshly marked refund can restore a hold. An unrefunded
        // checkout, paid auto top-up or historical purchase still exempts it.
        db
            .prepare(
                `UPDATE user SET quest_pollen_restricted = 1, quest_hold_lifted_by_purchase = 0
                 WHERE changes() = 1 AND quest_hold_lifted_by_purchase = 1
                   AND id = (SELECT user_id FROM stripe_checkout_credits WHERE session_id = ?)
                   AND NOT (${PURCHASED_SQL})`,
            )
            .bind(session.id),
    ]);
    if (debit.meta.changes) return;

    // Fulfillment may arrive even between the batch and this read. Only a
    // recorded reversal (not a newly arrived credit) rules out a retry.
    const reversed = await db
        .prepare(
            "SELECT 1 FROM stripe_checkout_credits WHERE session_id = ? AND refund_id IS NOT NULL",
        )
        .bind(session.id)
        .first();
    if (!reversed && (await readCheckoutPurchase(db, session)).pack) {
        throw new HTTPException(500, {
            message: "Refund awaiting checkout credit",
        });
    }
}

async function sendStripeEventToTinybird(
    env: CloudflareBindings,
    data: StripeEventData,
): Promise<void> {
    const e = env as unknown as Record<string, string>;
    const tinybirdUrl = e.TINYBIRD_STRIPE_INGEST_URL;
    const tinybirdToken = e.TINYBIRD_INGEST_TOKEN;

    if (!tinybirdUrl || !tinybirdToken) {
        console.log("Tinybird Stripe ingest not configured, skipping");
        return;
    }

    const event = {
        timestamp: new Date().toISOString(),
        event_type: data.eventType,
        event_id: data.eventId,
        session_id: data.sessionId,
        user_id: data.userId,
        amount_cents: data.amountCents,
        currency: data.currency,
        payment_status: data.paymentStatus,
        payment_method: data.paymentMethod,
        payment_method_raw: data.paymentMethodRaw ?? "",
        payment_method_wallet: data.paymentMethodWallet ?? "",
        payment_methods_offered: data.paymentMethodsOffered ?? "",
        presentment_currency: data.presentmentCurrency ?? "",
        presentment_amount: data.presentmentAmount ?? 0,
        card_country: data.cardCountry ?? "",
        card_brand: data.cardBrand ?? "",
        card_network: data.cardNetwork ?? "",
        risk_level: data.riskLevel ?? "",
        risk_score: data.riskScore ?? 0,
        customer_email: data.customerEmail,
        livemode: data.livemode ? 1 : 0,
        payload: JSON.stringify(data.payload),
    };

    try {
        const response = await fetch(tinybirdUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${tinybirdToken}`,
                "Content-Type": "application/x-ndjson",
            },
            body: JSON.stringify(event),
        });

        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            console.error(
                `Failed to send Stripe event to Tinybird: ${response.status}`,
            );
        }
    } catch {
        logStripeIngestFailure();
    }
}

function logStripeIngestFailure() {
    console.error("Failed to send Stripe event to Tinybird");
}

function checkoutSessionEventData(
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
    paymentStatus: string,
    paymentMethodsOffered?: string,
    presentment?: {
        currency: string;
        amount: number;
    },
): StripeEventData {
    return {
        eventType: event.type,
        eventId: event.id,
        sessionId: session.id,
        userId: session.metadata?.userId || "",
        amountCents: session.amount_total || 0,
        currency: session.currency || "usd",
        paymentStatus,
        paymentMethod: "unknown",
        paymentMethodsOffered,
        presentmentCurrency: presentment?.currency ?? "",
        presentmentAmount: presentment?.amount ?? 0,
        customerEmail: session.customer_email || "",
        livemode: event.livemode,
        payload: event,
    };
}

/**
 * Emit a checkout-session success to Tinybird (shared by
 * checkout.session.completed and async_payment_succeeded). On a failed
 * result, logs `failureLabel` with the result message instead. The send is
 * fired via waitUntil so the webhook ACK is not blocked.
 */
function emitCheckoutSessionAnalytics(
    c: {
        env: CloudflareBindings;
        executionCtx: { waitUntil(p: Promise<unknown>): void };
    },
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
    result: CheckoutSessionResult,
    failureLabel: string,
): void {
    if (result.success && session.metadata) {
        c.executionCtx.waitUntil(
            sendStripeEventToTinybird(
                c.env,
                checkoutSessionEventData(
                    event,
                    session,
                    session.payment_status || "unknown",
                    (session.payment_method_types ?? []).join(","),
                    {
                        currency: result.presentmentCurrency ?? "",
                        amount: result.presentmentAmount ?? 0,
                    },
                ),
            ).catch(logStripeIngestFailure),
        );
    } else {
        console.error(failureLabel, session.id, result.message);
    }
}

/**
 * Emit a payment_intent analytics event to Tinybird (shared by
 * payment_intent.succeeded and payment_intent.payment_failed). Fetches the
 * latest Charge for card_country + Radar fields, then sends. Fetch + send run
 * inside waitUntil so the webhook ACK is not blocked by the Stripe RTT.
 */
function emitPaymentIntentAnalytics(
    c: {
        env: CloudflareBindings;
        executionCtx: { waitUntil(p: Promise<unknown>): void };
    },
    stripe: Stripe,
    event: Stripe.Event,
    paymentIntent: Stripe.PaymentIntent,
    {
        paymentStatus,
        customerEmail,
        recordFailedCardFingerprint = false,
    }: {
        paymentStatus: string;
        customerEmail: string;
        recordFailedCardFingerprint?: boolean;
    },
): void {
    const methodsOffered = (paymentIntent.payment_method_types ?? []).join(",");

    c.executionCtx.waitUntil(
        (async () => {
            const charge = await fetchChargeForPaymentIntent(
                stripe,
                paymentIntent.id,
            );
            const snapshot = snapshotFromCharge(charge);
            if (recordFailedCardFingerprint) {
                await recordCardFingerprintFromCharge({
                    env: c.env,
                    event,
                    charge,
                    snapshot,
                    fallbackUserId: paymentIntent.metadata?.userId || "",
                });
            }
            await sendStripeEventToTinybird(c.env, {
                eventType: event.type,
                eventId: event.id,
                sessionId: paymentIntent.id,
                userId: paymentIntent.metadata?.userId || "",
                amountCents: paymentIntent.amount || 0,
                currency: paymentIntent.currency || "usd",
                paymentStatus,
                paymentMethod: snapshot.paymentMethod,
                paymentMethodRaw: snapshot.paymentMethodRaw,
                paymentMethodWallet: snapshot.paymentMethodWallet,
                paymentMethodsOffered: methodsOffered,
                cardCountry: snapshot.cardCountry,
                cardBrand: snapshot.cardBrand,
                cardNetwork: snapshot.cardNetwork,
                riskLevel: snapshot.riskLevel,
                riskScore: snapshot.riskScore,
                customerEmail,
                livemode: event.livemode,
                payload: event,
            });
        })().catch(logStripeIngestFailure),
    );
}

/**
 * Handle successful checkout session completion.
 * Credits the user's paid balance and persists observability fields.
 * The credit amount in USD is derived from the selected pack metadata.
 */
const handleCheckoutSessionCompleted = async (
    event: Stripe.Event,
    session: Stripe.Checkout.Session,
    env: CloudflareBindings,
): Promise<CheckoutSessionResult> => {
    const { userId, pack, message } = await readCheckoutPurchase(
        env.DB,
        session,
    );
    if (!pack) return { success: false, message };

    // Card-issuer country, brand, network, and Radar score arrive on the
    // separate charge.succeeded webhook and are written to Tinybird from
    // there. Keeping that data off the credit path keeps fulfillment fast
    // and removes a synchronous Stripe RTT that would otherwise gate every
    // pack purchase.
    const presentment = readPresentment(session);
    const sessionAmountTotal = session.amount_total ?? 0;
    const sessionCurrency = session.currency ?? "";

    const { credited } = await creditCheckoutSessionOnce({
        env,
        event,
        session,
        userId,
        creditsToAdd: pack.amountUsd,
    });

    if (!credited) {
        console.log(
            `Stripe: Skipping duplicate checkout credit for user ${userId} (session: ${session.id}, event: ${event.id})`,
        );
        return {
            success: true,
            message: `Skipped duplicate checkout credit for session ${session.id}`,
            duplicate: true,
        };
    }

    console.log(
        `Stripe: Credited $${pack.amountUsd} to user ${userId} (pack: $${pack.amountUsd}, paid: ${sessionAmountTotal} ${sessionCurrency}, presentment: ${presentment.presentmentAmount} ${presentment.presentmentCurrency}, session: ${session.id})`,
    );

    return {
        success: true,
        message: `Credited $${pack.amountUsd} to user ${userId}`,
        pollenCredited: pack.amountUsd,
        presentmentCurrency: presentment.presentmentCurrency,
        presentmentAmount: presentment.presentmentAmount,
    };
};

export const stripeWebhooksRoutes = new Hono<Env>()
    /**
     * POST /webhooks/stripe
     * Stripe webhook endpoint for payment events
     */
    .post("/stripe", async (c) => {
        const stripe = createStripeClient(c.env);
        const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET;

        if (!webhookSecret) {
            throw new HTTPException(500, {
                message: "Webhook secret not configured",
                cause: "STRIPE_WEBHOOK_SECRET is not set",
            });
        }

        const payload = await c.req.text();
        const signature = c.req.header("stripe-signature");

        if (!signature) {
            console.error("Missing stripe-signature header");
            return c.json({ error: "Missing signature" }, 400);
        }

        let event: Stripe.Event;

        try {
            event = await verifyWebhookSignature(
                stripe,
                payload,
                signature,
                webhookSecret,
            );
        } catch {
            // Stripe signature errors include the unverified payload and header.
            console.error("Webhook signature verification failed");
            return c.json({ error: "Invalid signature" }, 400);
        }

        if (event.livemode !== (c.env.STRIPE_MODE === "live")) {
            console.warn("Stripe webhook mode mismatch:", {
                eventId: event.id,
                livemode: event.livemode,
                stripeMode: c.env.STRIPE_MODE,
            });
            return c.json({ received: true });
        }

        console.log(`Stripe webhook received: ${event.type} (${event.id})`);

        switch (event.type) {
            case "charge.succeeded": {
                // The Charge IS the event payload, so we can read
                // payment_method_details + card.country + risk_score directly
                // without an additional Stripe API call. Pack credit still
                // happens via checkout.session.completed. The card fingerprint
                // feeds the new-card gate ledger so a tester rotating stolen
                // cards that happen to work locks the gate like failed ones.
                const charge = event.data.object as Stripe.Charge;
                const snapshot = snapshotFromCharge(charge);
                await recordCardFingerprintFromCharge({
                    env: c.env,
                    event,
                    charge,
                    snapshot,
                });
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(c.env, {
                        eventType: event.type,
                        eventId: event.id,
                        sessionId: charge.id,
                        userId: charge.metadata?.userId || "",
                        amountCents: charge.amount || 0,
                        currency: charge.currency || "usd",
                        paymentStatus: charge.status || "succeeded",
                        paymentMethod: snapshot.paymentMethod,
                        paymentMethodRaw: snapshot.paymentMethodRaw,
                        paymentMethodWallet: snapshot.paymentMethodWallet,
                        cardCountry: snapshot.cardCountry,
                        cardBrand: snapshot.cardBrand,
                        cardNetwork: snapshot.cardNetwork,
                        riskLevel: snapshot.riskLevel,
                        riskScore: snapshot.riskScore,
                        customerEmail:
                            charge.billing_details?.email ||
                            charge.receipt_email ||
                            "",
                        livemode: event.livemode,
                        payload: event,
                    }).catch(logStripeIngestFailure),
                );
                break;
            }

            case "checkout.session.completed": {
                const session = event.data.object as Stripe.Checkout.Session;

                if (session.payment_status === "paid") {
                    const result = await handleCheckoutSessionCompleted(
                        event,
                        session,
                        c.env,
                    );

                    if (result.success) {
                        await saveCheckoutCardAsDefault(stripe, session);
                    }

                    if (result.duplicate) {
                        break;
                    }

                    emitCheckoutSessionAnalytics(
                        c,
                        event,
                        session,
                        result,
                        "Failed to process checkout:",
                    );
                } else {
                    console.log(
                        `Checkout session ${session.id} not yet paid (status: ${session.payment_status})`,
                    );
                }
                break;
            }

            case "checkout.session.async_payment_succeeded": {
                const session = event.data.object as Stripe.Checkout.Session;

                const result = await handleCheckoutSessionCompleted(
                    event,
                    session,
                    c.env,
                );

                if (result.success) {
                    await saveCheckoutCardAsDefault(stripe, session);
                }

                if (result.duplicate) {
                    break;
                }

                emitCheckoutSessionAnalytics(
                    c,
                    event,
                    session,
                    result,
                    "Failed to process async payment:",
                );
                break;
            }

            case "checkout.session.async_payment_failed": {
                const session = event.data.object as Stripe.Checkout.Session;
                console.log(`Async payment failed for session ${session.id}`);
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(
                        c.env,
                        checkoutSessionEventData(
                            event,
                            session,
                            session.payment_status || "unpaid",
                            (session.payment_method_types ?? []).join(","),
                        ),
                    ).catch(logStripeIngestFailure),
                );
                break;
            }

            case "checkout.session.expired": {
                const session = event.data.object as Stripe.Checkout.Session;
                console.log(`Checkout session expired: ${session.id}`);
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(
                        c.env,
                        checkoutSessionEventData(event, session, "expired"),
                    ).catch(logStripeIngestFailure),
                );
                break;
            }

            case "payment_intent.succeeded": {
                const paymentIntent = event.data.object as Stripe.PaymentIntent;
                console.log(`Payment intent succeeded: ${paymentIntent.id}`);
                // Analytics-only path: the charge fetch + Tinybird send both
                // happen inside waitUntil so the webhook ACK is not blocked
                // by a Stripe RTT. Dashboards join checkout sessions to this
                // event for the real payment_method. The credit-grant path
                // (checkout.session.completed) intentionally does NOT do
                // this fetch.
                emitPaymentIntentAnalytics(c, stripe, event, paymentIntent, {
                    paymentStatus: paymentIntent.status || "succeeded",
                    customerEmail:
                        paymentIntent.receipt_email ||
                        (
                            paymentIntent as unknown as {
                                customer_email?: string;
                            }
                        ).customer_email ||
                        "",
                });
                break;
            }

            case "invoice.paid":
            case "invoice.payment_succeeded": {
                const invoice = event.data.object as Stripe.Invoice;
                const result = await creditAutoTopUpInvoice(c.env, invoice);
                if (result.credited) {
                    console.log(
                        `Stripe auto top-up invoice credited: ${invoice.id} (+$${result.pollenCredited})`,
                    );
                }
                // The credit outcome, so a paid invoice with no balance credit
                // shows up next to its payment.
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(c.env, {
                        eventType: event.type,
                        eventId: event.id,
                        sessionId: invoice.id,
                        userId: invoice.metadata?.[METADATA_USER_ID] || "",
                        amountCents: invoice.amount_paid || 0,
                        currency: invoice.currency || "usd",
                        paymentStatus: result.credited
                            ? "credited"
                            : result.reason,
                        paymentMethod: "unknown",
                        customerEmail: invoice.customer_email || "",
                        livemode: event.livemode,
                        payload: event,
                    }),
                );
                break;
            }

            case "invoice.payment_failed": {
                const invoice = event.data.object as Stripe.Invoice;
                await markAutoTopUpInvoiceFailed(
                    c.env,
                    invoice,
                    "Stripe could not charge the default payment method.",
                );
                break;
            }

            case "invoice.voided":
            case "invoice.marked_uncollectible": {
                const invoice = event.data.object as Stripe.Invoice;
                await markAutoTopUpInvoiceFailed(
                    c.env,
                    invoice,
                    "Stripe invoice can no longer be collected.",
                    { cleanupInvoice: false, disableAutoTopUp: false },
                );
                break;
            }

            case "payment_intent.payment_failed": {
                const paymentIntent = event.data.object as Stripe.PaymentIntent;
                console.log(`Payment intent failed: ${paymentIntent.id}`);
                // Analytics-only: same shape as payment_intent.succeeded.
                // Stripe doesn't fire charge.succeeded on a failed payment, so
                // we retrieve the failed Charge here to capture card_country
                // and Radar fields for the decline. Fetch + send live inside
                // waitUntil so the webhook ACK isn't blocked.
                emitPaymentIntentAnalytics(c, stripe, event, paymentIntent, {
                    paymentStatus: "failed",
                    customerEmail: paymentIntent.receipt_email || "",
                    recordFailedCardFingerprint: true,
                });
                break;
            }

            case "refund.created":
            case "refund.updated":
            case "refund.failed": {
                const refund = event.data.object as Stripe.Refund;
                console.log(`Refund ${event.type}: ${refund.id}`);
                // Ignore later metadata changes to old, manually handled refunds.
                if (
                    refund.status === "succeeded" &&
                    (event.type === "refund.created" ||
                        (event.type === "refund.updated" &&
                            event.data.previous_attributes?.status))
                ) {
                    await reverseCheckoutRefund(c.env.DB, stripe, refund);
                } else if (
                    c.env.ENVIRONMENT === "production" &&
                    event.livemode
                ) {
                    await alertReversedRefund(c.env, refund);
                }
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(c.env, {
                        eventType: event.type,
                        eventId: event.id,
                        sessionId:
                            getStripeId(refund.payment_intent) || refund.id,
                        userId: refund.metadata?.userId || "",
                        amountCents: refund.amount || 0,
                        currency: refund.currency || "usd",
                        paymentStatus: refund.status || "unknown",
                        paymentMethod: "refund",
                        customerEmail: "",
                        livemode: event.livemode,
                        payload: event,
                    }).catch(logStripeIngestFailure),
                );
                break;
            }

            default:
                console.log(`Unhandled Stripe event type: ${event.type}`);
        }

        return c.json({ received: true });
    });
