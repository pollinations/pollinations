import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import { HOLD_TTL_SECONDS } from "@shared/billing/wallet-holds.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { getPollenPackByKey, type PollenPack } from "@shared/pollen-packs.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type Stripe from "stripe";
import type { Env } from "../env.ts";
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
                quest_pollen_restricted = 0,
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
        console.error(failureLabel, result.message);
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
 * The buyer and pack a paid checkout session credits, or why it never will.
 * The refund handler asks the same question before it waits for a purchase.
 */
async function readCheckoutPurchase(
    session: Stripe.Checkout.Session,
    env: CloudflareBindings,
): Promise<{ userId: string; pack: PollenPack } | { rejected: string }> {
    const metadata = session.metadata;

    if (!metadata?.userId) {
        console.error("Missing userId in checkout session:", session.id);
        return { rejected: "Missing required metadata" };
    }

    const userId = metadata.userId;
    // Localized presentment subtotal (Adaptive Pricing), used only to confirm
    // the session was actually paid — never as a credit source. The amount credited
    // is the pack's fixed USD amount, looked up from packKey below.
    const presentmentSubtotal = Math.round(
        (session.amount_subtotal || 0) / 100,
    );
    const packKey = metadata.packKey;
    const pack = packKey ? getPollenPackByKey(packKey) : undefined;

    if (presentmentSubtotal <= 0) {
        console.error("Invalid payment amount:", session.amount_total);
        return { rejected: "Invalid payment amount" };
    }

    if (!pack) {
        console.error("Missing or invalid pack in checkout session:", {
            sessionId: session.id,
        });
        return { rejected: "Missing or invalid pack metadata" };
    }

    // Credit the pack's USD amount. Pack prices are fixed
    // constants, so the packKey from metadata is enough to look it up.
    const db = drizzle(env.DB);

    const [user] = await db
        .select({ id: userTable.id, packBalance: userTable.packBalance })
        .from(userTable)
        .where(eq(userTable.id, userId))
        .limit(1);

    if (!user) {
        console.error("User not found for checkout session:", session.id);
        return { rejected: "User not found" };
    }

    return { userId, pack };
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
    const purchase = await readCheckoutPurchase(session, env);
    if ("rejected" in purchase) {
        return { success: false, message: purchase.rejected };
    }
    const { userId, pack } = purchase;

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

type CreditedPurchase = {
    id: string;
    userId: string;
    credits: number;
    createdAt: number;
};

/**
 * The checkout or automatic top-up a payment credited, or null when it bought
 * no credits. Stripe does not order its events: a purchase that can still be
 * credited is credited when its own event arrives, so this throws and Stripe
 * sends the refund or dispute again.
 */
async function findCreditedPurchase(
    env: CloudflareBindings,
    stripe: Stripe,
    paymentIntent: string,
): Promise<CreditedPurchase | null> {
    const [session] = (
        await stripe.checkout.sessions.list({
            payment_intent: paymentIntent,
            limit: 1,
        })
    ).data;
    if (session) {
        const credit = await env.DB.prepare(
            "SELECT session_id AS id, user_id AS userId, pollen_credited AS credits, created_at AS createdAt FROM stripe_checkout_credits WHERE session_id = ?",
        )
            .bind(session.id)
            .first<CreditedPurchase>();
        if (credit) return credit;
        if ("rejected" in (await readCheckoutPurchase(session, env))) {
            return null;
        }
        throw new Error(`Checkout session ${session.id} is not credited yet`);
    }

    const [invoicePayment] = (
        await stripe.invoicePayments.list({
            payment: { type: "payment_intent", payment_intent: paymentIntent },
            limit: 1,
        })
    ).data;
    const invoiceId = getStripeId(invoicePayment?.invoice);
    if (!invoiceId) return null;
    const topUp = await env.DB.prepare(
        "SELECT 'auto:' || stripe_invoice_id AS id, user_id AS userId, amount_usd AS credits, completed_at AS createdAt, status, failure_reason AS failureReason FROM stripe_auto_top_up_attempt WHERE stripe_invoice_id = ?",
    )
        .bind(invoiceId)
        .first<
            CreditedPurchase & { status: string; failureReason: string | null }
        >();
    if (!topUp || topUp.status === "paid") return topUp;
    if (topUp.failureReason?.startsWith("verification mismatch:")) return null;
    // A failed attempt is credited too once a later payment of it succeeds.
    throw new Error(`Invoice ${invoiceId} is not credited yet`);
}

const isFailedRefund = ({ status }: Stripe.Refund) =>
    status === "failed" || status === "canceled";

// Inquiries (warning_*) and prevented disputes move no money.
const isOpenOrLostDispute = ({ status }: Stripe.Dispute) =>
    status !== "won" &&
    status !== "prevented" &&
    !status.startsWith("warning_");

/**
 * The refunds and disputes of a charge: those that stand, and those that
 * failed or were won and so owe back what they took.
 */
async function readReversals(stripe: Stripe, charge: Stripe.Charge) {
    const [refunds, disputes] = await Promise.all([
        stripe.refunds
            .list({ charge: charge.id, limit: 100 })
            .autoPagingToArray({ limit: 1000 }),
        stripe.disputes
            .list({ charge: charge.id, limit: 100 })
            .autoPagingToArray({ limit: 1000 }),
    ]);
    return {
        standing: [
            ...refunds.filter(({ status }) => status === "succeeded"),
            ...disputes.filter(isOpenOrLostDispute),
        ].filter(({ currency }) => currency === charge.currency),
        ended: [
            ...refunds.filter(isFailedRefund),
            ...disputes.filter(({ status }) => status === "won"),
        ].filter(({ currency }) => currency === charge.currency),
    };
}

type ReversalClaim = { rowId: string; share: number };

/**
 * Gives back what failed refunds and won disputes took. What a standing one
 * could not take because of them moves to its row instead.
 */
async function settleEndedReversals(
    env: CloudflareBindings,
    purchase: { userId: string; credits: number },
    purchasePrefix: string,
    standing: ReversalClaim[],
    ended: ReversalClaim[],
): Promise<void> {
    const rowsJson = `(
        SELECT json_group_object(session_id, pollen_credited) FROM (
            SELECT session_id, pollen_credited FROM stripe_checkout_credits
            WHERE user_id = ? AND instr(session_id, ?) = 1
            ORDER BY session_id
        )
    )`;
    const before = await env.DB.prepare(`SELECT ${rowsJson} AS json`)
        .bind(purchase.userId, purchasePrefix)
        .first<string>("json");
    const taken = new Map(
        Object.entries<number>(JSON.parse(before ?? "{}")).map(
            ([rowId, credited]) => [rowId, -credited],
        ),
    );
    const takenBy = (claims: ReversalClaim[]) =>
        claims.reduce((sum, { rowId }) => sum + (taken.get(rowId) ?? 0), 0);
    const shareOf = (claims: ReversalClaim[]) =>
        claims.reduce((sum, { share }) => sum + share, 0);

    const holding = ended.filter(({ rowId }) => (taken.get(rowId) ?? 0) > 0);
    if (!holding.length) return;
    // One without a row takes its own share after this.
    const applied = standing.filter(({ rowId }) => taken.has(rowId));
    const held = takenBy(holding);
    const appliedShare = shareOf(applied);
    const kept = Math.max(
        0,
        Math.min(
            held,
            purchase.credits * Math.min(1, appliedShare) - takenBy(applied),
            // More than this was missing because it had been spent.
            purchase.credits * (appliedShare + shareOf(holding) - 1),
        ),
    );

    const rows: Record<string, number> = {};
    for (const { rowId } of holding) rows[rowId] = 0;
    let unassigned = kept;
    for (const { rowId, share } of applied) {
        const own = taken.get(rowId) ?? 0;
        const moved = Math.max(
            0,
            Math.min(unassigned, purchase.credits * share - own),
        );
        rows[rowId] = own + moved;
        unassigned -= moved;
    }
    const [balance] = await env.DB.batch([
        // Only if no other event changed the rows since they were read.
        env.DB.prepare(
            `UPDATE user
            SET pack_balance = ROUND(
                COALESCE(pack_balance, 0) + ?, ${POLLEN_BILLING_PRECISION}
            )
            WHERE id = ? AND ${rowsJson} = ?`,
        ).bind(
            held - kept,
            purchase.userId,
            purchase.userId,
            purchasePrefix,
            before,
        ),
        env.DB.prepare(
            `UPDATE stripe_checkout_credits
            SET pollen_credited = (
                SELECT -ROUND(value, ${POLLEN_BILLING_PRECISION})
                FROM json_each(?) WHERE key = session_id
            )
            WHERE changes() = 1
                AND session_id IN (SELECT key FROM json_each(?))`,
        ).bind(JSON.stringify(rows), JSON.stringify(rows)),
    ]);
    if (!balance.meta.changes) {
        // Stripe sends the event again.
        throw new Error("Stripe reversal: credits changed while settling");
    }
}

/**
 * Takes back the unspent paid credit of a refunded or disputed payment, or
 * gives it back when the refund failed or the dispute was won.
 *
 * Every refund and dispute has one row in stripe_checkout_credits holding the
 * negative amount it took, so repeated events change nothing. The rows of one
 * purchase together never take more than the share of it that Stripe reports
 * as refunded or disputed. Each event first settles what failed refunds and won
 * disputes took. Rows carry their purchase's date: quests sum the credits since
 * a launch date, and the two have to cancel in the same window.
 */
async function reverseCredit(
    env: CloudflareBindings,
    stripe: Stripe,
    event: Stripe.Event,
    reversal: {
        id: string;
        amount: number;
        currency: string;
        charge: Stripe.Charge | string | null;
    },
): Promise<void> {
    const charge =
        typeof reversal.charge === "string"
            ? await stripe.charges.retrieve(reversal.charge)
            : reversal.charge;
    const paymentIntent = getStripeId(charge?.payment_intent);
    const purchase = paymentIntent
        ? await findCreditedPurchase(env, stripe, paymentIntent)
        : null;
    if (!charge || !purchase) {
        console.warn(
            `Stripe reversal: no credited purchase for ${reversal.id}, adjust credits by hand if it paid for any`,
        );
        return;
    }
    if (reversal.currency !== charge.currency) {
        console.warn(
            `Stripe reversal: ${reversal.id} is not in its charge's currency, adjust credits by hand`,
        );
        return;
    }

    const purchasePrefix = `reversal:${purchase.id}:`;
    const insertReversal = `INSERT INTO stripe_checkout_credits (
        session_id, event_id, event_type, user_id, pollen_credited, created_at
    )`;

    const { standing, ended } = await readReversals(stripe, charge);
    const isStanding = standing.some(({ id }) => id === reversal.id);
    if (!isStanding) {
        // So an event of its success that is still running takes nothing.
        await env.DB.prepare(
            `${insertReversal} VALUES (?, ?, ?, ?, 0, ?)
            ON CONFLICT (session_id) DO NOTHING`,
        )
            .bind(
                purchasePrefix + reversal.id,
                event.id,
                event.type,
                purchase.userId,
                purchase.createdAt,
            )
            .run();
    }
    await settleEndedReversals(
        env,
        purchase,
        purchasePrefix,
        standing.map(({ id, amount }) => ({
            rowId: purchasePrefix + id,
            share: amount / charge.amount_captured,
        })),
        ended.map(({ id, amount }) => ({
            rowId: purchasePrefix + id,
            share: amount / charge.amount_captured,
        })),
    );
    if (isStanding) {
        // Above 1 when a refunded payment is disputed too.
        const standingShare =
            standing.reduce((total, { amount }) => total + amount, 0) /
            charge.amount_captured;
        const reversedCredits = purchase.credits * Math.min(1, standingShare);
        const rowId = purchasePrefix + reversal.id;
        // Rounded up, so the parts of a full refund add up to the purchase.
        const scale = 10 ** POLLEN_BILLING_PRECISION;
        const ownCredits =
            Math.ceil(
                (purchase.credits * reversal.amount * scale) /
                    charge.amount_captured,
            ) / scale;
        // Credit set aside for running requests counts as spent. Auto top-up
        // goes off so the lower balance does not charge the card again.
        await env.DB.batch([
            env.DB.prepare(
                `${insertReversal}
                SELECT ?, ?, ?, id, -ROUND(MAX(0, MIN(
                    COALESCE(pack_balance, 0) - (
                        SELECT COALESCE(SUM(amount), 0) FROM wallet_hold
                        WHERE user_id = user.id AND bucket = 'pack'
                            AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
                    ),
                    ?,
                    ? + (
                        SELECT COALESCE(SUM(pollen_credited), 0)
                        FROM stripe_checkout_credits
                        WHERE user_id = user.id AND instr(session_id, ?) = 1
                    )
                )), ${POLLEN_BILLING_PRECISION}), ?
                FROM user WHERE id = ?
                ON CONFLICT (session_id) DO NOTHING`,
            ).bind(
                rowId,
                event.id,
                event.type,
                ownCredits,
                reversedCredits,
                purchasePrefix,
                purchase.createdAt,
                purchase.userId,
            ),
            env.DB.prepare(
                `UPDATE user
                SET pack_balance = ROUND(
                    COALESCE(pack_balance, 0) + (
                        SELECT pollen_credited FROM stripe_checkout_credits
                        WHERE session_id = ?
                    ),
                    ${POLLEN_BILLING_PRECISION}
                ),
                auto_top_up_enabled = 0
                WHERE id = ? AND changes() = 1`,
            ).bind(rowId, purchase.userId),
        ]);
    }
    console.log(
        `Stripe reversal: settled credits of user ${purchase.userId} for ${reversal.id}`,
    );
}

// Events can arrive late or out of order, so the current status decides.
async function applyRefund(
    env: CloudflareBindings,
    stripe: Stripe,
    event: Stripe.Event,
    refundId: string,
): Promise<void> {
    const refund = await stripe.refunds.retrieve(refundId, {
        expand: ["charge"],
    });
    if (refund.status === "succeeded" || isFailedRefund(refund)) {
        await reverseCredit(env, stripe, event, refund);
    }
}

async function applyDispute(
    env: CloudflareBindings,
    stripe: Stripe,
    event: Stripe.Event,
    disputeId: string,
): Promise<void> {
    const dispute = await stripe.disputes.retrieve(disputeId, {
        expand: ["charge"],
    });
    if (dispute.status === "won" || isOpenOrLostDispute(dispute)) {
        await reverseCredit(env, stripe, event, dispute);
    }
}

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

            case "charge.dispute.funds_withdrawn":
            case "charge.dispute.funds_reinstated": {
                const dispute = event.data.object as Stripe.Dispute;
                await applyDispute(c.env, stripe, event, dispute.id);
                break;
            }

            case "refund.created":
            case "refund.updated":
            case "refund.failed": {
                const refund = event.data.object as Stripe.Refund;
                console.log(`Refund ${event.type}: ${refund.id}`);
                // Other updates, such as a new receipt reference, change no
                // credits.
                if (
                    event.type !== "refund.updated" ||
                    event.data.previous_attributes?.status
                ) {
                    await applyRefund(c.env, stripe, event, refund.id);
                }
                c.executionCtx.waitUntil(
                    sendStripeEventToTinybird(c.env, {
                        eventType: event.type,
                        eventId: event.id,
                        sessionId:
                            refund.payment_intent?.toString() || refund.id,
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
