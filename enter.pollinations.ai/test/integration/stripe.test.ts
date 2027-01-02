import { HOLD_TTL_SECONDS } from "@shared/billing/wallet-holds.ts";

test("eight failed cards are recorded without a webhook account ban", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();

    const customer = mockCustomer("cus_test_card_gate");
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.checkoutSessions.push({
        id: "cs_fraud",
        object: "checkout.session",
        mode: "payment",
        customer: customer.id,
        status: "open",
        url: "https://checkout.stripe.test/fraud",
    });
    for (const fingerprint of [
        "fp_gate_1",
        "fp_gate_2",
        "fp_gate_3",
        "fp_gate_4",
        "fp_gate_5",
        "fp_gate_6",
        "fp_gate_7",
        "fp_gate_8",
    ]) {
        const paymentIntentId = `pi_${fingerprint}`;
        mocks.stripe.state.paymentIntents.push({
            id: paymentIntentId,
            object: "payment_intent",
            status: "requires_payment_method",
            amount: 1000,
            currency: "usd",
            metadata: { userId },
            payment_method_types: ["card"],
            receipt_email: "buyer@example.com",
            latest_charge: {
                id: `ch_${fingerprint}`,
                object: "charge",
                amount: 1000,
                currency: "usd",
                status: "failed",
                customer: "cus_test_card_gate",
                payment_intent: paymentIntentId,
                metadata: { userId },
                billing_details: { email: "buyer@example.com" },
                payment_method_details: {
                    type: "card",
                    card: {
                        fingerprint,
                        brand: "visa",
                        country: "US",
                        network: "visa",
                    },
                },
                outcome: { risk_level: "elevated", risk_score: 61 },
            },
        });

        const response = await postSignedStripeWebhook(
            createCardPaymentFailedEvent({
                eventId: `evt_${fingerprint}`,
                paymentIntentId,
                userId,
            }),
        );
        expect(response.status).toBe(200);
    }

    await expect
        .poll(async () => {
            const rows = await drizzle(env.DB)
                .select()
                .from(stripeCardFingerprintAttemptTable)
                .where(eq(stripeCardFingerprintAttemptTable.userId, userId));
            return rows.length;
        })
        .toBe(8);
    const [user] = await drizzle(env.DB)
        .select()
        .from(userTable)
        .where(eq(userTable.id, userId));
    expect(user.banned).not.toBe(true);
    expect(mocks.stripe.state.checkoutSessions[0].status).toBe("open");
    expect(
        (
            await SELF.fetch(`${base}/checkout/p10`, {
                headers: {
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                redirect: "manual",
            })
        ).status,
    ).toBe(302);
});

import { createExecutionContext, env, SELF } from "cloudflare:test";
import { createHash, createHmac } from "node:crypto";
import {
    stripeCardFingerprintAttempt as stripeCardFingerprintAttemptTable,
    stripeCheckoutCredits as stripeCheckoutCreditsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import {
    calculateServiceFeeCents,
    describePollenPack,
    getPollenPackByAmount,
    getPollenPackByKey,
    POLLEN_PACK_LINE_TYPE,
    POLLEN_PACKS,
    SERVICE_FEE_LINE_TYPE,
    SERVICE_FEE_NAME,
} from "@shared/pollen-packs.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type Stripe from "stripe";
import { expect, vi } from "vitest";
import worker from "../../src/index.ts";
import { checkQuestsForUser } from "../../src/services/quest-checker.ts";
import { ACCOUNT_SETUP_QUEST_GROUP } from "../../src/services/quests/index.ts";
import { creditAutoTopUpInvoice } from "../../src/utils/stripe-billing/index.ts";
import { STRIPE_NEW_CARD_GATE_METADATA } from "../../src/utils/stripe-card-gate.ts";
import { test } from "../fixtures.ts";
import {
    type MockStripeState,
    mockCardPaymentMethod,
    mockCustomer,
} from "../mocks/stripe.ts";

const base = "http://localhost:3000/api/stripe";
const stripeWebhookUrl = "http://localhost:3000/api/webhooks/stripe";
const stripePmcId = "pmc_1SrYT96O03AauPe8ijLy6sZU";
const checkoutAmounts = POLLEN_PACKS.map((pack) => `/checkout/${pack.packKey}`);

test("limits all billing session creation for the same buyer while purchase status stays accessible", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    const limit = vi.fn(async () => ({ success: false }));
    const request = (path: string, method: string) =>
        worker.fetch(
            new Request(`${base}${path}`, {
                method,
                headers: {
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
            }),
            { ...env, ACTION_RATE_LIMITER: { limit } },
            createExecutionContext(),
        );

    const hosted = await request("/checkout/p10", "GET");
    expect(hosted.status).toBe(302);
    const back = new URL(hosted.headers.get("location") ?? "");
    expect(back.searchParams.get("checkout_error")).toBe("rate_limited");
    for (const path of ["/checkout/p5/session", "/billing/portal"]) {
        const response = await request(path, "POST");
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
        expect(await response.json()).toMatchObject({
            error: expect.any(String),
        });
    }
    const status = await request("/checkout/sessions/missing", "GET");
    expect(status.status).toBe(404);
    expect(limit.mock.calls).toEqual(
        Array(3).fill([{ key: `stripe-session:user:${userId}` }]),
    );
    expect(mocks.stripe.state.checkoutSessions).toHaveLength(0);
});

function signStripeWebhookPayload(payload: string): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET)
        .update(`${timestamp}.${payload}`, "utf8")
        .digest("hex");
    return `t=${timestamp},v1=${signature}`;
}

function expectUsdPriceData(
    body: Record<string, string> | undefined,
    amountUsd: number,
    expectedName?: string,
): void {
    expect(body?.["line_items[0][price]"]).toBeUndefined();
    expect(body?.["line_items[0][price_data][currency]"]).toBe("usd");
    expect(body?.["line_items[0][price_data][unit_amount]"]).toBe(
        String(amountUsd * 100),
    );
    expect(body?.["line_items[0][price_data][tax_behavior]"]).toBe("exclusive");
    if (expectedName) {
        expect(body?.["line_items[0][price_data][product_data][name]"]).toBe(
            expectedName,
        );
    }
    expect(body?.["line_items[1][price]"]).toBeUndefined();
    expect(body?.["line_items[1][price_data][currency]"]).toBe("usd");
    expect(body?.["line_items[1][price_data][unit_amount]"]).toBe(
        String(calculateServiceFeeCents(amountUsd * 100)),
    );
    expect(body?.["line_items[1][price_data][tax_behavior]"]).toBe("exclusive");
    expect(body?.["line_items[1][price_data][product_data][name]"]).toBe(
        SERVICE_FEE_NAME,
    );
    expect(
        body?.[
            "invoice_creation[invoice_data][rendering_options][amount_tax_display]"
        ],
    ).toBe("exclude_tax");
}

function createAutoTopUpInvoiceEvent(
    type:
        | "invoice.paid"
        | "invoice.payment_succeeded"
        | "invoice.payment_failed"
        | "invoice.voided"
        | "invoice.marked_uncollectible",
    invoiceId: string,
    userId: string,
    invoiceOverrides: Record<string, unknown> = {},
) {
    const defaultPackAmountCents = 1000;
    const defaultServiceFeeCents = calculateServiceFeeCents(
        defaultPackAmountCents,
    );
    const defaultPaidAmountCents =
        defaultPackAmountCents + defaultServiceFeeCents;

    return {
        id: `evt_${type.replaceAll(".", "_")}_${invoiceId}`,
        type,
        livemode: false,
        data: {
            object: {
                id: invoiceId,
                object: "invoice",
                customer: "cus_webhook",
                status: getInvoiceStatusForEvent(type),
                amount_due: defaultPaidAmountCents,
                amount_paid:
                    type === "invoice.paid" ||
                    type === "invoice.payment_succeeded"
                        ? defaultPaidAmountCents
                        : 0,
                currency: "usd",
                metadata: {
                    pollinations_user_id: userId,
                    pollinations_purpose: "auto_top_up",
                },
                ...invoiceOverrides,
            },
        },
    };
}

function getInvoiceStatusForEvent(type: string): string {
    if (type === "invoice.paid" || type === "invoice.payment_succeeded") {
        return "paid";
    }
    if (type === "invoice.voided") return "void";
    if (type === "invoice.marked_uncollectible") return "uncollectible";
    return "open";
}

async function insertAutoTopUpAttempt({
    id = crypto.randomUUID(),
    userId,
    invoiceId,
    status = "pending",
    amountUsd = 10,
    completedAt = null,
    createdAt = Date.now(),
    updatedAt = createdAt,
}: {
    id?: string;
    userId: string;
    invoiceId: string | null;
    status?: string;
    amountUsd?: number;
    completedAt?: number | null;
    createdAt?: number;
    updatedAt?: number;
}) {
    await env.DB.prepare(
        `INSERT INTO stripe_auto_top_up_attempt (
            id,
            user_id,
            stripe_invoice_id,
            amount_usd,
            status,
            created_at,
            updated_at,
            completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
        .bind(
            id,
            userId,
            invoiceId,
            amountUsd,
            status,
            createdAt,
            updatedAt,
            completedAt,
        )
        .run();
}

async function postSignedStripeWebhook(
    payloadObject: Record<string, unknown>,
): Promise<Response> {
    const payload = JSON.stringify(payloadObject);
    return SELF.fetch(stripeWebhookUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "stripe-signature": signStripeWebhookPayload(payload),
        },
        body: payload,
    });
}

async function getSeededUserId(): Promise<string> {
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");
    return user.id;
}

function createCardPaymentFailedEvent({
    eventId,
    paymentIntentId,
    userId,
}: {
    eventId: string;
    paymentIntentId: string;
    userId: string;
}): Record<string, unknown> {
    return {
        id: eventId,
        type: "payment_intent.payment_failed",
        livemode: false,
        data: {
            object: {
                id: paymentIntentId,
                object: "payment_intent",
                amount: 1000,
                currency: "usd",
                status: "requires_payment_method",
                metadata: { userId },
                payment_method_types: ["card"],
                receipt_email: "buyer@example.com",
            },
        },
    };
}

test.for(checkoutAmounts)(
    "%s should only be accessible when authenticated via session cookie",
    async (route, { sessionToken, mocks }) => {
        await mocks.enable("stripe", "tinybird");
        // Signed out, the link goes back to the wallet, which asks to sign in.
        const anonymousResponse = await SELF.fetch(`${base}${route}`, {
            method: "GET",
            redirect: "manual",
        });
        expect(anonymousResponse.status).toBe(302);
        const back = new URL(anonymousResponse.headers.get("location") ?? "");
        expect(back.pathname).toBe("/pollen");
        expect(back.searchParams.get("pack")).toBe(route.split("/").pop());
        expect(back.searchParams.has("checkout_error")).toBe(false);
        expect(checkoutSessionRequests(mocks.stripe.state)).toHaveLength(0);

        const sessionCookieResponse = await SELF.fetch(`${base}${route}`, {
            method: "GET",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
            },
            redirect: "manual",
        });
        expect(sessionCookieResponse.status).toBe(302);
    },
);

test("GET /api/stripe/products returns pack list", async () => {
    const response = await SELF.fetch(`${base}/products`);
    expect(response.status).toBe(200);

    const data = (await response.json()) as {
        packs: {
            packKey: string;
            amount: number;
            description: string;
        }[];
    };
    expect(data.packs).toEqual(
        POLLEN_PACKS.map((pack) => ({
            packKey: pack.packKey,
            amount: pack.amountUsd,
            description: describePollenPack(pack),
        })),
    );
});

test("GET /api/stripe/checkout/:packKey sends invalid pack keys back to the wallet", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    for (const path of ["/checkout/invalid", "/checkout/10"]) {
        const response = await SELF.fetch(`${base}${path}`, {
            method: "GET",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
            },
            redirect: "manual",
        });
        expect(response.status).toBe(302);
        const back = new URL(response.headers.get("location") ?? "");
        expect(back.pathname).toBe("/pollen");
        expect(back.searchParams.get("checkout_error")).toBe("failed");
        expect(back.searchParams.has("pack")).toBe(false);
    }
});

// The browser follows this link, so a checkout that can't open goes back to
// the page it came from with the reason, never to a JSON error.
test.for([
    {
        name: "signed out",
        query: `?return=top-up&redirect=${encodeURIComponent("https://app.example/chat")}`,
        signedIn: false,
        stripeDown: false,
        expected: {
            pathname: "/top-up",
            pack: "p5",
            checkoutError: null,
            redirect: "https://app.example/chat",
        },
    },
    {
        name: "Stripe fails",
        query: "?return=top-up",
        signedIn: true,
        stripeDown: true,
        expected: {
            pathname: "/top-up",
            pack: "p5",
            checkoutError: "failed",
            redirect: null,
        },
    },
])(
    "GET /api/stripe/checkout/p5 sends the buyer back when $name",
    async (testCase, { sessionToken, mocks }) => {
        await mocks.enable("stripe", "tinybird");
        if (testCase.stripeDown)
            mocks.stripe.state.onCheckoutSessionCreated = async () => {
                throw new Error("Stripe unavailable");
            };

        const response = await SELF.fetch(
            `${base}/checkout/p5${testCase.query}`,
            {
                headers: testCase.signedIn
                    ? { cookie: `better-auth.session_token=${sessionToken}` }
                    : {},
                redirect: "manual",
            },
        );
        expect(response.status).toBe(302);
        const back = new URL(response.headers.get("location") ?? "");
        expect(back.origin).toBe(new URL(env.STRIPE_SUCCESS_URL).origin);
        expect({
            pathname: back.pathname,
            pack: back.searchParams.get("pack"),
            checkoutError: back.searchParams.get("checkout_error"),
            redirect: back.searchParams.get("redirect"),
        }).toEqual(testCase.expected);
        // Stripe failing reaches the error log, which infra-watch reads.
        expect(
            mocks.tinybird.state.errorEvents.map((e) => [
                e.route_path,
                e.status,
                e.message,
            ]),
        ).toEqual(
            testCase.stripeDown
                ? [
                      [
                          "/api/stripe/checkout/:packKey",
                          500,
                          "Failed to create checkout session",
                      ],
                  ]
                : [],
        );
    },
);

test("POST /api/stripe/checkout/:packKey/session reports a Stripe failure as a 500", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    mocks.stripe.state.onCheckoutSessionCreated = async () => {
        throw new Error("Stripe unavailable");
    };
    const response = await startWalletCheckout(
        "p5",
        `better-auth.session_token=${sessionToken}`,
    );
    expect(response.status).toBe(500);
    expect(mocks.tinybird.state.errorEvents).toMatchObject([
        {
            route_path: "/api/stripe/checkout/:packKey/session",
            status: 500,
            message: "Failed to create checkout session",
        },
    ]);
});

test("GET /api/stripe/checkout/:packKey reuses the stable Stripe customer", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(`${base}/checkout/p10`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        redirect: "manual",
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("checkout.stripe.test");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({
            id: userTable.id,
            stripeCustomerId: userTable.stripeCustomerId,
        })
        .from(userTable)
        .limit(1);

    expect(user?.stripeCustomerId).toBe("cus_mock_1");
    const checkoutRequest = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    );
    expect(checkoutRequest?.body.customer).toBe("cus_mock_1");
    expect(checkoutRequest?.body.payment_method_configuration).toBe(
        stripePmcId,
    );
    expect(checkoutRequest?.body["customer_update[address]"]).toBe("auto");
});

test("GET /api/stripe/checkout/p10 sets pack identity in session metadata", async ({
    sessionToken,
    mocks,
}) => {
    const pack = getPollenPackByKey("p10");
    expect(pack).toBeDefined();
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(`${base}/checkout/${pack?.packKey}`, {
        method: "GET",
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
        redirect: "manual",
    });
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expect(body).toBeTruthy();

    // No cf-ipcountry header → USD default cohort. Checkout stays USD-native
    // and Adaptive Pricing may localize presentment where supported.
    expectUsdPriceData(body, pack?.amountUsd ?? 0);
    expect(body?.["adaptive_pricing[enabled]"]).toBe("true");

    // Session metadata carries the pack identity so the webhook can look up
    // the pack's fixed USD amount to credit. cohort identifies which routing
    // branch was taken.
    expect(body?.["metadata[packKey]"]).toBe(pack?.packKey);
    expect(body?.["metadata[cohort]"]).toBe("USD");
    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.gate}]`]).toBe(
        "ok",
    );
    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.count24h}]`]).toBe(
        "0",
    );
    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.limit24h}]`]).toBe(
        "4",
    );

    // payment_intent metadata mirrors session metadata for Stripe dashboard
    // inspection and reconciliation.
    expect(body?.["payment_intent_data[metadata][packKey]"]).toBe(
        pack?.packKey,
    );
    expect(
        body?.[
            `payment_intent_data[metadata][${STRIPE_NEW_CARD_GATE_METADATA.gate}]`
        ],
    ).toBe("ok");
    expect(body?.["payment_method_options[card][request_three_d_secure]"]).toBe(
        "any",
    );
    // Buyers may opt in to save the card; saved cards prefill next time.
    expect(body?.["saved_payment_method_options[payment_method_save]"]).toBe(
        "enabled",
    );
});

test("crypto checkout offers only crypto in USD without card options", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(
        `${base}/checkout/p5?payment_method=crypto`,
        {
            headers: { cookie: `better-auth.session_token=${sessionToken}` },
            redirect: "manual",
        },
    );
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expectUsdPriceData(body, 5);
    expect(body?.["adaptive_pricing[enabled]"]).toBe("false");
    expect(body?.payment_method_configuration).toBeUndefined();
    expect(body?.["payment_method_types[0]"]).toBe("crypto");
    expect(
        body?.["payment_method_options[card][request_three_d_secure]"],
    ).toBeUndefined();
    expect(
        body?.["saved_payment_method_options[payment_method_save]"],
    ).toBeUndefined();
});

test("GET /api/stripe/checkout marks new-card gate locked after four distinct failed cards in 24h", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();

    for (const fingerprint of [
        "fp_gate_1",
        "fp_gate_2",
        "fp_gate_3",
        "fp_gate_4",
    ]) {
        const paymentIntentId = `pi_${fingerprint}`;
        mocks.stripe.state.paymentIntents.push({
            id: paymentIntentId,
            object: "payment_intent",
            status: "requires_payment_method",
            amount: 1000,
            currency: "usd",
            metadata: { userId },
            payment_method_types: ["card"],
            receipt_email: "buyer@example.com",
            latest_charge: {
                id: `ch_${fingerprint}`,
                object: "charge",
                amount: 1000,
                currency: "usd",
                status: "failed",
                customer: "cus_test_card_gate",
                payment_intent: paymentIntentId,
                metadata: { userId },
                billing_details: { email: "buyer@example.com" },
                payment_method_details: {
                    type: "card",
                    card: {
                        fingerprint,
                        brand: "visa",
                        country: "US",
                        network: "visa",
                    },
                },
                outcome: { risk_level: "elevated", risk_score: 61 },
            },
        });

        const response = await postSignedStripeWebhook(
            createCardPaymentFailedEvent({
                eventId: `evt_${fingerprint}`,
                paymentIntentId,
                userId,
            }),
        );
        expect(response.status).toBe(200);
    }

    const response = await SELF.fetch(`${base}/checkout/p10`, {
        method: "GET",
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
        redirect: "manual",
    });
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expect(body).toBeTruthy();

    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.gate}]`]).toBe(
        "locked",
    );
    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.count24h}]`]).toBe(
        "4",
    );
    expect(body?.[`metadata[${STRIPE_NEW_CARD_GATE_METADATA.limit24h}]`]).toBe(
        "4",
    );
    expect(
        body?.[
            `payment_intent_data[metadata][${STRIPE_NEW_CARD_GATE_METADATA.gate}]`
        ],
    ).toBe("locked");
    expect(
        body?.[
            `payment_intent_data[metadata][${STRIPE_NEW_CARD_GATE_METADATA.count24h}]`
        ],
    ).toBe("4");
    expect(body?.["payment_method_options[card][request_three_d_secure]"]).toBe(
        "any",
    );
});

test("GET /api/stripe/checkout/p2 uses the top-up label", async ({
    sessionToken,
    mocks,
}) => {
    const pack = getPollenPackByKey("p2");
    expect(pack).toBeDefined();
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(`${base}/checkout/${pack?.packKey}`, {
        method: "GET",
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
        redirect: "manual",
    });
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expect(body).toBeTruthy();

    // No cf-ipcountry header → USD default cohort.
    expectUsdPriceData(body, pack?.amountUsd ?? 0, pack?.checkoutName);
    expect(body?.["adaptive_pricing[enabled]"]).toBe("true");

    expect(body?.["metadata[packKey]"]).toBe(pack?.packKey);
    expect(body?.["metadata[cohort]"]).toBe("USD");
    expect(body?.["payment_intent_data[metadata][packKey]"]).toBe(
        pack?.packKey,
    );
});

// Cohort routing: cf-ipcountry determines analytics metadata. Checkout sends
// USD price_data and leaves presentment localization to Stripe AP. Each cohort
// label must round-trip header → handler → echoed metadata[cohort], holding the
// USD-native price_data, AP-on, and buy-pollen PMC contract constant.
test.for([
    { country: "BR", cohort: "BR", pack: "p5", amountUsd: 5 },
    { country: "NL", cohort: "EU_CORE", pack: "p10", amountUsd: 10 },
    { country: "CN", cohort: "APAC_ALIPAY", pack: "p20", amountUsd: 20 },
    { country: "IN", cohort: "INDIA", pack: "p10", amountUsd: 10 },
    { country: "GB", cohort: "UK", pack: "p5", amountUsd: 5 },
])(
    "cohort $cohort: cf-ipcountry=$country → USD price_data + AP on + buy-pollen PMC",
    async ({ country, cohort, pack, amountUsd }, { sessionToken, mocks }) => {
        await mocks.enable("stripe", "tinybird");

        const response = await SELF.fetch(`${base}/checkout/${pack}`, {
            method: "GET",
            headers: {
                cookie: `better-auth.session_token=${sessionToken}`,
                "cf-ipcountry": country,
            },
            redirect: "manual",
        });
        expect(response.status).toBe(302);

        const body = mocks.stripe.state.requests.find(
            (request) => request.path === "/v1/checkout/sessions",
        )?.body;
        expect(body).toBeTruthy();

        expectUsdPriceData(body, amountUsd);
        expect(body?.["adaptive_pricing[enabled]"]).toBe("true");
        expect(body?.payment_method_configuration).toBe(stripePmcId);
        expect(body?.["metadata[cohort]"]).toBe(cohort);
    },
);

test("cohort MO spoof regression: cf-ipcountry=MO → USD default (NOT APAC_ALIPAY)", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    // The 5,000-charge live audit showed 99.8% of MO billing-country charges
    // were US-issued cards. MO must drop to USD default.
    const response = await SELF.fetch(`${base}/checkout/p5`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
            "cf-ipcountry": "MO",
        },
        redirect: "manual",
    });
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expect(body).toBeTruthy();

    expectUsdPriceData(body, 5);
    expect(body?.["adaptive_pricing[enabled]"]).toBe("true");
    expect(body?.payment_method_configuration).toBe(stripePmcId);
    expect(body?.["metadata[cohort]"]).toBe("USD");
});

test("POST /api/stripe/billing/portal creates a Stripe Portal session", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(`${base}/billing/portal`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({}),
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as { url: string };
    expect(data.url).toContain("billing.stripe.test");

    const portalRequest = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/billing_portal/sessions",
    );
    expect(portalRequest?.body.customer).toBe("cus_mock_1");
    expect(portalRequest?.body.configuration).toBe("bpc_mock_1");

    const portalConfiguration = mocks.stripe.state.portalConfigurations[0];
    expect(portalConfiguration).toMatchObject({
        id: "bpc_mock_1",
        metadata: {
            pollinations_portal: "billing_details_v1",
        },
        business_profile: {
            headline:
                "Manage your payment methods, billing details, and invoices.",
        },
        features: {
            customer_update: {
                enabled: true,
                allowed_updates: ["name", "address", "tax_id"],
            },
            invoice_history: {
                enabled: true,
            },
            payment_method_update: {
                enabled: true,
                payment_method_configuration: "pmc_1TUpob6O03AauPe8EgmA4mvg",
            },
        },
    });
});

test("POST /api/stripe/billing/portal returns to standalone top-up without changing the shared default", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const response = await SELF.fetch(`${base}/billing/portal`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            return: "top-up",
            redirect: "https://app.example/chat",
        }),
    });
    expect(response.status).toBe(200);
    const request = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/billing_portal/sessions",
    );
    const url = new URL(String(request?.body.return_url));
    expect(url.origin).toBe(new URL(env.STRIPE_SUCCESS_URL).origin);
    expect(url.pathname).toBe("/top-up");
    expect(url.searchParams.get("redirect")).toBe("https://app.example/chat");
    expect(url.searchParams.get("stripe_billing_return")).toBe("true");
    const defaultUrl = new URL(
        String(mocks.stripe.state.portalConfigurations[0].default_return_url),
    );
    expect(defaultUrl.pathname).toBe("/pollen");
    expect(defaultUrl.searchParams.has("redirect")).toBe(false);
});

test("POST /api/stripe/billing/portal opens adding a card and comes back to the chosen pack", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const open = (body: Record<string, string>) =>
        SELF.fetch(`${base}/billing/portal`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify(body),
        });

    expect(
        (await open({ return: "top-up", flow: "card", pack: "p50" })).status,
    ).toBe(200);
    // Anything else opens the portal's home page; an unknown pack is dropped.
    expect((await open({ flow: "default", pack: "p7" })).status).toBe(200);
    expect(
        (await open({ return: "top-up", flow: "details", pack: "p20" })).status,
    ).toBe(200);

    const [card, other, details] = mocks.stripe.state.requests.filter(
        (request) => request.path === "/v1/billing_portal/sessions",
    );
    // Auto top-up with missing details opens them directly, then comes back.
    expect(details?.body["flow_data[type]"]).toBe("customer_update");
    expect(details?.body["flow_data[after_completion][type]"]).toBe("redirect");
    const detailsBack = new URL(
        String(
            details?.body["flow_data[after_completion][redirect][return_url]"],
        ),
    );
    expect(detailsBack.pathname).toBe("/top-up");
    expect(detailsBack.searchParams.get("pack")).toBe("p20");
    expect(card?.body["flow_data[type]"]).toBe("payment_method_update");
    expect(card?.body["flow_data[after_completion][type]"]).toBe("redirect");
    const back = new URL(
        String(card?.body["flow_data[after_completion][redirect][return_url]"]),
    );
    expect(back.pathname).toBe("/top-up");
    expect(back.searchParams.get("stripe_billing_return")).toBe("true");
    // The chosen pack is selected again on return.
    expect(back.searchParams.get("pack")).toBe("p50");
    expect(other?.body["flow_data[type]"]).toBeUndefined();
    expect(
        new URL(String(other?.body.return_url)).searchParams.has("pack"),
    ).toBe(false);
});

test("POST /api/stripe/billing/portal returns to Credits for any other return value", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    for (const value of ["/top-up", "https://evil.example", 123, null]) {
        mocks.stripe.state.requests.length = 0;
        const response = await SELF.fetch(`${base}/billing/portal`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({ return: value }),
        });
        expect(response.status).toBe(200);
        const request = mocks.stripe.state.requests.find(
            (request) => request.path === "/v1/billing_portal/sessions",
        );
        const url = new URL(String(request?.body.return_url));
        expect(url.origin).toBe(new URL(env.STRIPE_SUCCESS_URL).origin);
        expect(url.pathname).toBe("/pollen");
        expect(url.searchParams.get("stripe_billing_return")).toBe("true");
    }
});

test("POST /api/stripe/billing/portal updates existing Stripe Portal headline", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    mocks.stripe.state.portalConfigurations.push({
        id: "bpc_existing",
        object: "billing_portal.configuration",
        active: true,
        is_default: false,
        metadata: {
            pollinations_portal: "billing_details_v1",
        },
        name: "Pollinations Billing Portal",
        default_return_url: null,
        business_profile: {
            headline: null,
        },
        features: {
            customer_update: {
                enabled: true,
                allowed_updates: ["name", "address", "tax_id"],
            },
            invoice_history: {
                enabled: true,
            },
            payment_method_update: {
                enabled: true,
            },
        },
    });

    const response = await SELF.fetch(`${base}/billing/portal`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({ flow: "default" }),
    });

    expect(response.status).toBe(200);
    const portalRequest = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/billing_portal/sessions",
    );
    expect(portalRequest?.body.configuration).toBe("bpc_existing");

    const updateRequest = mocks.stripe.state.requests.find(
        (request) =>
            request.path === "/v1/billing_portal/configurations/bpc_existing",
    );
    expect(updateRequest?.body["business_profile[headline]"]).toBe(
        "Manage your payment methods, billing details, and invoices.",
    );
    expect(
        updateRequest?.body[
            "features[payment_method_update][payment_method_configuration]"
        ],
    ).toBe("pmc_1TUpob6O03AauPe8EgmA4mvg");
    expect(mocks.stripe.state.portalConfigurations[0].business_profile).toEqual(
        {
            headline:
                "Manage your payment methods, billing details, and invoices.",
        },
    );
});

test("GET /api/stripe/billing returns default card billing address", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_billing_details");
    customer.business_name = "Analytical Engines Ltd";
    customer.name = null;
    customer.email = null;
    customer.address = null;
    customer.invoice_settings.default_payment_method = "pm_billing_details";

    const paymentMethod = mockCardPaymentMethod(
        "pm_billing_details",
        customer.id,
    );
    paymentMethod.billing_details = {
        name: "Ada Lovelace",
        email: "ada@example.com",
        address: {
            line1: "123 Engine Way",
            line2: "Suite 4",
            city: "London",
            state: null,
            postal_code: "EC1A 1BB",
            country: "GB",
        },
    };

    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(paymentMethod);

    await db
        .update(userTable)
        .set({ stripeCustomerId: customer.id })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/billing`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
            "cf-ipcountry": "IN",
        },
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        ipCountry: string | null;
        paymentMethods: { isDefault: boolean }[];
        billingDetails: {
            name: string | null;
            email: string | null;
            line1: string | null;
            line2: string | null;
            city: string | null;
            state: string | null;
            postalCode: string | null;
            country: string | null;
        } | null;
    };
    expect(data.ipCountry).toBe("IN");
    expect(data.paymentMethods.some((m) => m.isDefault)).toBe(true);
    // The company is its own field; the name is the person's.
    expect(data.billingDetails).toEqual({
        name: "Ada Lovelace",
        company: "Analytical Engines Ltd",
        taxIds: [],
        email: "ada@example.com",
        line1: "123 Engine Way",
        line2: "Suite 4",
        city: "London",
        state: null,
        postalCode: "EC1A 1BB",
        country: "GB",
    });
});

// Stripe Tax uses the customer's address when it has any field (failing if
// it is invalid) and the default card's otherwise: never a mix of both.
const cardAddress = {
    line1: "1 Market St",
    line2: null,
    city: "San Francisco",
    state: "CA",
    postal_code: "94105",
    country: "US",
};
const blankAddress = {
    line1: null,
    line2: null,
    city: null,
    state: null,
    postal_code: null,
    country: null,
};
test.for([
    {
        name: "a partial customer address stays whole",
        customerAddress: {
            ...blankAddress,
            postal_code: "10001",
            country: "US",
        },
        expected: { ...blankAddress, postal_code: "10001", country: "US" },
        complete: true,
    },
    {
        name: "no customer address uses the card's",
        customerAddress: null,
        expected: cardAddress,
        complete: true,
    },
    {
        name: "a customer address without a country is incomplete",
        customerAddress: { ...blankAddress, postal_code: "10001" },
        expected: { ...blankAddress, postal_code: "10001" },
        complete: false,
    },
    {
        name: "a customer address of empty fields counts as none",
        customerAddress: { ...blankAddress, line1: "" },
        expected: cardAddress,
        complete: true,
    },
])(
    "GET /api/stripe/billing: $name",
    async (testCase, { sessionToken, mocks }) => {
        await mocks.enable("stripe", "tinybird");

        const db = drizzle(env.DB);
        const [user] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .limit(1);
        if (!user) throw new Error("Expected seeded test user");

        const customer = mockCustomer("cus_billing_address_source");
        customer.address = testCase.customerAddress;
        customer.invoice_settings.default_payment_method = "pm_billing_address";
        const paymentMethod = mockCardPaymentMethod(
            "pm_billing_address",
            customer.id,
        );
        paymentMethod.billing_details.address = cardAddress;
        mocks.stripe.state.customers.push(customer);
        mocks.stripe.state.paymentMethods.push(paymentMethod);
        await db
            .update(userTable)
            .set({ stripeCustomerId: customer.id })
            .where(eq(userTable.id, user.id));

        const response = await SELF.fetch(`${base}/billing`, {
            headers: { cookie: `better-auth.session_token=${sessionToken}` },
        });
        expect(response.status).toBe(200);
        const data = (await response.json()) as {
            billingDetails: Record<string, unknown>;
            billingDetailsComplete: boolean;
        };
        const { postal_code, ...rest } = testCase.expected;
        expect(data.billingDetails).toMatchObject({
            ...rest,
            postalCode: postal_code,
        });
        expect(data.billingDetailsComplete).toBe(testCase.complete);
    },
);

test("GET /api/stripe/billing returns the last pack bought", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);
    if (!user) throw new Error("Expected seeded test user");

    const lastPack = async () => {
        const response = await SELF.fetch(`${base}/billing`, {
            headers: { cookie: `better-auth.session_token=${sessionToken}` },
        });
        expect(response.status).toBe(200);
        const data = (await response.json()) as {
            lastPackPollen: number | null;
        };
        return data.lastPackPollen;
    };

    expect(await lastPack()).toBeNull();

    await env.DB.prepare("UPDATE user SET last_pack_pollen = 10 WHERE id = ?")
        .bind(user.id)
        .run();

    expect(await lastPack()).toBe(10);
});

test("GET /api/stripe/billing shows auto top-up unavailable without changing its setting", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_missing_default_card");
    mocks.stripe.state.customers.push(customer);

    await db
        .update(userTable)
        .set({
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/billing`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
        },
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        autoTopUp: { enabled: boolean };
        paymentMethods: { isDefault: boolean }[];
        billingDetailsComplete: boolean;
    };
    expect(data.autoTopUp.enabled).toBe(false);
    expect(data.paymentMethods.some((m) => m.isDefault)).toBe(false);
    expect(data.billingDetailsComplete).toBe(true);

    const [updatedUser] = await db
        .select({ autoTopUpEnabled: userTable.autoTopUpEnabled })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(true);
});

test("GET /api/stripe/billing shows auto top-up unavailable until billing details return", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_missing_billing_address");
    customer.address = null;
    customer.invoice_settings.default_payment_method = "pm_missing_address";

    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_missing_address", customer.id),
    );

    await db
        .update(userTable)
        .set({
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/billing`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
        },
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        autoTopUp: { enabled: boolean };
        paymentMethods: { isDefault: boolean }[];
        billingDetailsComplete: boolean;
    };
    expect(data.autoTopUp.enabled).toBe(false);
    expect(data.paymentMethods.some((m) => m.isDefault)).toBe(true);
    expect(data.billingDetailsComplete).toBe(false);

    const [updatedUser] = await db
        .select({ autoTopUpEnabled: userTable.autoTopUpEnabled })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(true);

    // The stored setting remains enabled while details are temporarily missing.
    customer.address = { country: "EE" } as typeof customer.address;
    const restored = await SELF.fetch(`${base}/billing`, {
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
    });
    const after = (await restored.json()) as {
        autoTopUp: { enabled: boolean };
        billingDetailsComplete: boolean;
    };
    expect(after.billingDetailsComplete).toBe(true);
    expect(after.autoTopUp.enabled).toBe(true);
});

test("GET /api/stripe/billing shows pending auto top-up invoice payment link", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_pending_invoice");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_pending_payment_link";
    const hostedInvoiceUrl =
        "https://invoice.stripe.com/i/acct_test/pending_payment";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: customer.id,
        status: "open",
        amount_due: 1000,
        amount_paid: 0,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
        hosted_invoice_url: hostedInvoiceUrl,
    });

    const response = await SELF.fetch(`${base}/billing`, {
        method: "GET",
        headers: {
            cookie: `better-auth.session_token=${sessionToken}`,
        },
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        autoTopUp: {
            enabled: boolean;
            lastIssue: {
                kind: string;
                invoiceUrl?: string;
            } | null;
        };
    };
    expect(data.autoTopUp.enabled).toBe(true);
    expect(data.autoTopUp.lastIssue).toMatchObject({
        kind: "pending_payment",
        invoiceUrl: hostedInvoiceUrl,
    });
    expect(
        mocks.stripe.state.requests.some(
            (request) => request.path === `/v1/invoices/${invoiceId}`,
        ),
    ).toBe(true);
});

test("PATCH /api/stripe/auto-top-up uses fixed threshold and rejects invalid pack values", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const customThresholdResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            enabled: false,
            thresholdPollen: 37,
            packAmountUsd: 10,
        }),
    });

    expect(customThresholdResponse.status).toBe(200);
    const customThresholdData = (await customThresholdResponse.json()) as {
        autoTopUp: { packAmountUsd: number };
    };
    // The threshold is fixed (shared constant); nothing the client sends.
    expect(customThresholdData.autoTopUp).not.toHaveProperty("thresholdPollen");
    expect(customThresholdData.autoTopUp.packAmountUsd).toBe(20);

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);
    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_range");
    customer.invoice_settings.default_payment_method = "pm_card_range";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card_range", customer.id),
    );
    await db
        .update(userTable)
        .set({ stripeCustomerId: customer.id })
        .where(eq(userTable.id, user.id));

    const unsupportedPackResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            enabled: true,
            packAmountUsd: 2,
        }),
    });

    expect(unsupportedPackResponse.status).toBe(400);
    const unsupportedPackData = (await unsupportedPackResponse.json()) as {
        error: string;
    };
    expect(unsupportedPackData.error).toBe("Invalid auto top-up pack amount.");
});

test("PATCH /api/stripe/auto-top-up validates request shape", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const headers = {
        "Content-Type": "application/json",
        cookie: `better-auth.session_token=${sessionToken}`,
    };

    const malformedResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers,
        body: "{",
    });
    expect(malformedResponse.status).toBe(400);

    const missingEnabledResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({}),
    });
    expect(missingEnabledResponse.status).toBe(400);
    await expect(missingEnabledResponse.json()).resolves.toEqual({
        error: "enabled must be boolean",
    });

    const stringEnabledResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: "true", packAmountUsd: 10 }),
    });
    expect(stringEnabledResponse.status).toBe(400);

    const missingPackResponse = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: true }),
    });
    expect(missingPackResponse.status).toBe(400);
    await expect(missingPackResponse.json()).resolves.toEqual({
        error: "packAmountUsd must be a finite number",
    });
});

test("PATCH /api/stripe/auto-top-up keeps configured pack when disabling", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await env.DB.prepare(
        `UPDATE user
            SET auto_top_up_enabled = 1,
                auto_top_up_amount_usd = 10
            WHERE id = ?`,
    )
        .bind(user.id)
        .run();

    const response = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            enabled: false,
        }),
    });

    expect(response.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT auto_top_up_enabled AS autoTopUpEnabled,
            auto_top_up_amount_usd AS autoTopUpAmountUsd
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            autoTopUpEnabled: number | boolean | null;
            autoTopUpAmountUsd: number | null;
        }>();

    expect(updatedUser?.autoTopUpEnabled).toBe(0);
    expect(updatedUser?.autoTopUpAmountUsd).toBe(10);
});

test("PATCH /api/stripe/auto-top-up requires a default card before enabling", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            enabled: true,
            packAmountUsd: 10,
        }),
    });

    expect(response.status).toBe(400);
    const data = (await response.json()) as { error: string };
    expect(data.error).toContain("default payment method");
});

test("PATCH /api/stripe/auto-top-up does not charge immediately when balance is below threshold", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_enable_only");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: false,
            autoTopUpAmountUsd: 100,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/auto-top-up`, {
        method: "PATCH",
        headers: {
            "Content-Type": "application/json",
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            enabled: true,
            packAmountUsd: 100,
        }),
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        autoTopUp: {
            enabled: boolean;
            packAmountUsd: number;
        };
    };
    expect(data.autoTopUp.enabled).toBe(true);
    expect(data.autoTopUp.packAmountUsd).toBe(100);

    expect(mocks.stripe.state.invoices).toHaveLength(0);
    expect(
        mocks.stripe.state.requests.some(
            (request) => request.path === "/v1/invoices",
        ),
    ).toBe(false);

    const [updatedUser] = await db
        .select({
            packBalance: userTable.packBalance,
            autoTopUpEnabled: userTable.autoTopUpEnabled,
        })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.packBalance).toBe(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(true);
});

test.for([
    {
        name: "disabled even with high balance and invalid pack",
        setup: {
            autoTopUpEnabled: false,
            packBalance: 6,
            autoTopUpAmountUsd: 7,
        },
        reason: "auto top-up disabled",
    },
    {
        name: "paid balance is above threshold even with invalid pack",
        setup: {
            autoTopUpEnabled: true,
            packBalance: 6,
            autoTopUpAmountUsd: 7,
        },
        reason: "paid balance above threshold",
    },
    {
        name: "balance is at threshold and configured pack is invalid",
        setup: {
            autoTopUpEnabled: true,
            packBalance: 5,
            autoTopUpAmountUsd: 7,
        },
        reason: "auto top-up pack invalid",
    },
])(
    "POST /api/stripe/auto-top-up/trigger skips before Stripe when $name",
    async ({ setup, reason }, { sessionToken, mocks }) => {
        void sessionToken;
        await mocks.enable("stripe", "tinybird");

        const db = drizzle(env.DB);
        const [user] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .limit(1);

        expect(user).toBeTruthy();
        if (!user) throw new Error("Expected seeded test user");

        await db.update(userTable).set(setup).where(eq(userTable.id, user.id));

        const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                userId: user.id,
                environment: env.ENVIRONMENT,
            }),
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            status: "skipped",
            reason,
        });

        expect(mocks.stripe.state.invoices).toHaveLength(0);
        expect(
            mocks.stripe.state.requests.some(
                (request) => request.path === "/v1/invoices",
            ),
        ).toBe(false);
        const attempts = await env.DB.prepare(
            `SELECT COUNT(*) AS count FROM stripe_auto_top_up_attempt WHERE user_id = ?`,
        )
            .bind(user.id)
            .first<{ count: number }>();
        expect(attempts?.count).toBe(0);
    },
);

test("POST /api/stripe/auto-top-up/trigger creates and pays auto top-up invoice", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");
    const pack = getPollenPackByAmount(10);
    expect(pack).toBeDefined();
    if (!pack) throw new Error("Expected $10 credit pack");

    const customer = mockCustomer("cus_auto_top_up");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        status: string;
        invoiceId?: string;
    };
    expect(data.status).toBe("created");
    expect(data.invoiceId).toBe("in_mock_1");

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            packBalance: number | null;
        }>();
    expect(updatedUser?.packBalance).toBe(1);

    const attempt = await env.DB.prepare(
        `SELECT status, completed_at AS completedAt
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind("in_mock_1")
        .first<{ status: string; completedAt: number | null }>();
    expect(attempt?.status).toBe("pending");
    expect(attempt?.completedAt).toBeNull();

    const invoiceRequest = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/invoices",
    );
    const payRequest = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/invoices/in_mock_1/pay",
    );
    expect(invoiceRequest?.body.customer).toBe(customer.id);
    expect(invoiceRequest?.body.auto_advance).toBe("false");
    expect(invoiceRequest?.idempotencyKey).toMatch(
        /^pollinations:auto-top-up:[0-9a-f-]+:invoice$/,
    );
    expect(invoiceRequest?.body["metadata[pollinations_purpose]"]).toBe(
        "auto_top_up",
    );
    expect(invoiceRequest?.body["rendering[amount_tax_display]"]).toBe(
        "exclude_tax",
    );

    const serviceFeeCents = calculateServiceFeeCents(pack.amountUsd * 100);
    expect(mocks.stripe.state.invoiceItems).toEqual([
        expect.objectContaining({
            amount: pack.amountUsd * 100,
            amount_excluding_tax: pack.amountUsd * 100,
            currency: "usd",
            metadata: expect.objectContaining({
                line_type: POLLEN_PACK_LINE_TYPE,
                packKey: pack.packKey,
            }),
        }),
        expect.objectContaining({
            amount: serviceFeeCents,
            amount_excluding_tax: serviceFeeCents,
            currency: "usd",
            description: SERVICE_FEE_NAME,
            metadata: expect.objectContaining({
                line_type: SERVICE_FEE_LINE_TYPE,
                serviceFeeCents: String(serviceFeeCents),
            }),
        }),
    ]);
    const invoiceItemRequests = mocks.stripe.state.requests.filter(
        (request) => request.path === "/v1/invoiceitems",
    );
    expect(invoiceItemRequests).toHaveLength(2);
    expect(invoiceItemRequests[0]?.body.tax_behavior).toBe("exclusive");
    expect(invoiceItemRequests[0]?.idempotencyKey).toMatch(/:pack-item$/);
    expect(invoiceItemRequests[1]?.body.tax_behavior).toBe("exclusive");
    expect(invoiceItemRequests[1]?.idempotencyKey).toMatch(
        /:service-fee-item$/,
    );

    expect(
        mocks.stripe.state.invoices.find(
            (invoice) => invoice.id === "in_mock_1",
        )?.amount_due,
    ).toBe(pack.amountUsd * 100 + serviceFeeCents);
    expect(payRequest).toBeDefined();
});

test("POST /api/stripe/auto-top-up/trigger followed by webhook credits once", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_inline_then_webhook");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const triggerResponse = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });
    expect(triggerResponse.status).toBe(200);

    const afterTrigger = await env.DB.prepare(
        `SELECT pack_balance AS packBalance FROM user WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    expect(afterTrigger?.packBalance).toBe(1);

    const webhookResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", "in_mock_1", user.id),
    );
    expect(webhookResponse.status).toBe(200);

    const afterWebhook = await env.DB.prepare(
        `SELECT pack_balance AS packBalance,
            last_pack_pollen AS lastPackPollen
        FROM user WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            packBalance: number | null;
            lastPackPollen: number | null;
        }>();
    expect(afterWebhook).toEqual({ packBalance: 11, lastPackPollen: 10 });

    const duplicateResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", "in_mock_1", user.id),
    );
    expect(duplicateResponse.status).toBe(200);

    const afterDuplicate = await env.DB.prepare(
        `SELECT pack_balance AS packBalance FROM user WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    expect(afterDuplicate?.packBalance).toBe(11);
});

test("POST /api/stripe/auto-top-up/trigger disables auto top-up when setup is incomplete", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_missing_card");
    mocks.stripe.state.customers.push(customer);

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        status: string;
        reason?: string;
    };
    expect(data).toMatchObject({
        status: "skipped",
        reason: "missing default payment method",
    });

    const [updatedUser] = await db
        .select({ autoTopUpEnabled: userTable.autoTopUpEnabled })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(false);
});

test("POST /api/stripe/auto-top-up/trigger disables when Stripe customer is deleted", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_deleted");
    customer.deleted = true;
    mocks.stripe.state.customers.push(customer);

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "skipped",
        reason: "deleted Stripe customer",
    });

    const [updatedUser] = await db
        .select({
            autoTopUpEnabled: userTable.autoTopUpEnabled,
        })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(false);
    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "POST" && request.path === "/v1/customers",
        ),
    ).toBe(false);
});

test("POST /api/stripe/auto-top-up/trigger leaves SCA invoices pending", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_sca");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    mocks.stripe.state.payBehavior["in_mock_1"] = {
        statusCode: 402,
        error: {
            type: "StripeInvalidRequestError",
            code: "invoice_payment_intent_requires_action",
            message:
                "This payment requires additional user action before it can be completed successfully.",
            payment_intent: { status: "requires_action" },
        },
    };

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "created",
        invoiceId: "in_mock_1",
    });

    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason, completed_at AS completedAt
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind("in_mock_1")
        .first<{
            status: string;
            failureReason: string | null;
            completedAt: number | null;
        }>();
    expect(attempt?.status).toBe("pending");
    expect(attempt?.failureReason).toBeNull();
    expect(attempt?.completedAt).toBeNull();

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance,
            auto_top_up_enabled AS autoTopUpEnabled
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            packBalance: number | null;
            autoTopUpEnabled: number | boolean | null;
        }>();
    expect(updatedUser?.packBalance).toBe(1);
    expect(updatedUser?.autoTopUpEnabled).toBe(1);

    const voidedInvoiceCalls = mocks.stripe.state.requests.filter(
        (request) =>
            request.method === "POST" &&
            request.path === "/v1/invoices/in_mock_1/void",
    );
    expect(voidedInvoiceCalls).toHaveLength(0);
});

test("POST /api/stripe/auto-top-up/trigger leaves failed pay attempts pending", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_auth_failed");
    customer.invoice_settings.default_payment_method = "pm_auth_failed";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_auth_failed", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    mocks.stripe.state.payBehavior["in_mock_1"] = {
        statusCode: 402,
        error: {
            type: "StripeCardError",
            code: "payment_intent_authentication_failure",
            message: "The provided payment method has failed authentication.",
        },
    };

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "created",
        invoiceId: "in_mock_1",
    });

    const updatedUser = await env.DB.prepare(
        `SELECT auto_top_up_enabled AS autoTopUpEnabled
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ autoTopUpEnabled: number | boolean | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind("in_mock_1")
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.autoTopUpEnabled).toBe(1);
    expect(attempt?.status).toBe("pending");
    expect(attempt?.failureReason).toBeNull();
    expect(
        mocks.stripe.state.invoices.find(
            (invoice) => invoice.id === "in_mock_1",
        )?.status,
    ).toBe("open");
});

test("POST /api/stripe/auto-top-up/trigger skips during claim window", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_cooldown");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await env.DB.prepare(
        `UPDATE user
            SET pack_balance = 1,
                stripe_customer_id = ?,
                auto_top_up_enabled = 1,
                auto_top_up_amount_usd = 10
            WHERE id = ?`,
    )
        .bind(customer.id, user.id)
        .run();
    await insertAutoTopUpAttempt({
        id: "attempt_claimed_cooldown",
        userId: user.id,
        invoiceId: null,
        status: "claimed",
    });

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    const data = (await response.json()) as {
        status: string;
        reason?: string;
    };
    expect(data.status).toBe("skipped");
    expect(data.reason).toContain("attempt_claimed_cooldown");
    expect(
        mocks.stripe.state.requests.some(
            (request) => request.path === "/v1/invoices",
        ),
    ).toBe(false);
});

test("POST /api/stripe/auto-top-up/trigger expires stale claimed attempts", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const customer = mockCustomer("cus_auto_top_up_stale_claim");
    customer.invoice_settings.default_payment_method = "pm_card";
    mocks.stripe.state.customers.push(customer);
    mocks.stripe.state.paymentMethods.push(
        mockCardPaymentMethod("pm_card", customer.id),
    );

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            stripeCustomerId: customer.id,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const staleAt = Date.now() - 6 * 60 * 1000;
    await insertAutoTopUpAttempt({
        id: "attempt_stale_claim",
        userId: user.id,
        invoiceId: null,
        status: "claimed",
        createdAt: staleAt,
        updatedAt: staleAt,
    });

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "created",
        invoiceId: "in_mock_1",
    });

    const staleAttempt = await env.DB.prepare(
        `SELECT COUNT(*) AS count
        FROM stripe_auto_top_up_attempt
        WHERE id = ?`,
    )
        .bind("attempt_stale_claim")
        .first<{ count: number }>();
    expect(staleAttempt?.count).toBe(0);
});

test("POST /api/stripe/auto-top-up/trigger voids stale pending invoices", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_stale_pending";
    const staleAt = Date.now() - 25 * 60 * 60 * 1000;
    await insertAutoTopUpAttempt({
        id: "attempt_stale_pending",
        userId: user.id,
        invoiceId,
        status: "pending",
        createdAt: staleAt,
        updatedAt: staleAt,
    });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "open",
        amount_due: 1000,
        amount_paid: 0,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "skipped",
    });
    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "POST" &&
                request.path === `/v1/invoices/${invoiceId}/void`,
        ),
    ).toBe(true);
    expect(
        mocks.stripe.state.invoices.find((invoice) => invoice.id === invoiceId)
            ?.status,
    ).toBe("void");

    const updatedUser = await env.DB.prepare(
        `SELECT auto_top_up_enabled AS autoTopUpEnabled
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ autoTopUpEnabled: number | boolean | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE id = ?`,
    )
        .bind("attempt_stale_pending")
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.autoTopUpEnabled).toBe(1);
    expect(attempt?.status).toBe("failed");
    expect(attempt?.failureReason).toContain("invoice expired");
});

test("POST /api/stripe/auto-top-up/trigger credits stale paid pending invoices", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
        })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_stale_paid_pending";
    const staleAt = Date.now() - 25 * 60 * 60 * 1000;
    await insertAutoTopUpAttempt({
        id: "attempt_stale_paid_pending",
        userId: user.id,
        invoiceId,
        status: "pending",
        createdAt: staleAt,
        updatedAt: staleAt,
    });
    const stalePaidCents = 1000 + calculateServiceFeeCents(1000);
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "paid",
        amount_due: stalePaidCents,
        amount_paid: stalePaidCents,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: user.id, environment: env.ENVIRONMENT }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
        status: "skipped",
    });
    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "POST" && request.path === "/v1/invoices",
        ),
    ).toBe(false);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status, completed_at AS completedAt
        FROM stripe_auto_top_up_attempt
        WHERE id = ?`,
    )
        .bind("attempt_stale_paid_pending")
        .first<{ status: string; completedAt: number | null }>();

    expect(updatedUser?.packBalance).toBe(11);
    expect(attempt?.status).toBe("paid");
    expect(attempt?.completedAt).toBeTypeOf("number");
});

test("automatic top-ups reject the previous token even with stale bindings", async () => {
    const previous = "previous-top-up-test-token".repeat(2);
    const current = "current-top-up-test-token".repeat(2);
    const bindings = {
        ...env,
        ENVIRONMENT: "production" as const,
        PLN_ENTER_TOKEN: current,
        AUTO_TOP_UP_PREVIOUS_TOKEN_SHA256: createHash("sha256")
            .update(previous)
            .digest("hex"),
        AUTO_TOP_UP_PREVIOUS_TOKEN_UNTIL: new Date(
            Date.now() + 60_000,
        ).toISOString(),
    };
    const post = (token: string) =>
        worker.fetch(
            new Request(`${base}/auto-top-up/trigger`, {
                method: "POST",
                headers: { Authorization: `Bearer ${token}` },
                body: "{}",
            }),
            bindings,
            createExecutionContext(),
        );

    expect((await post(previous)).status).toBe(401);
    const response = await post(current);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Missing userId" });
});

test("POST /api/stripe/auto-top-up/trigger rejects environment mismatch", async () => {
    const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            userId: "user_test",
            environment: "production",
        }),
    });

    expect(response.status).toBe(401);
    const data = (await response.json()) as { error: string };
    expect(data.error).toBe("Environment mismatch");
});

test.for([
    { name: "missing token", authorization: undefined },
    { name: "empty token", authorization: "Bearer " },
    { name: "wrong token", authorization: "Bearer wrong-token" },
])(
    "POST /api/stripe/auto-top-up/trigger rejects $name",
    async ({ authorization }) => {
        const headers: Record<string, string> = {};
        if (authorization) headers.Authorization = authorization;

        const response = await SELF.fetch(`${base}/auto-top-up/trigger`, {
            method: "POST",
            headers,
        });

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toEqual({
            error: "Unauthorized",
        });
    },
);

test("POST /api/webhooks/stripe refuses an oversized body before reading it all", async () => {
    // Streamed without Content-Length, so only counting the bytes stops it.
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (sent++ < 9) controller.enqueue(chunk);
            else controller.close();
        },
    });
    const response = await SELF.fetch(stripeWebhookUrl, {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=0" },
        body,
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("8 MiB");
});

test("POST /api/webhooks/stripe accepts wrong-mode events without writes", async ({
    sessionToken,
}) => {
    void sessionToken;
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);
    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ packBalance: 1, autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_wrong_mode";
    const event = {
        ...createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
        livemode: true,
    };

    const response = await postSignedStripeWebhook(event);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });

    const [updatedUser] = await db
        .select({ packBalance: userTable.packBalance })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);
    expect(updatedUser?.packBalance).toBe(1);

    const attempt = await env.DB.prepare(
        `SELECT COUNT(*) AS count
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ count: number }>();
    expect(attempt?.count).toBe(0);
});

test("POST /api/webhooks/stripe credits paid auto top-up invoice once", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe");
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({
            packBalance: 1,
            autoTopUpEnabled: true,
            autoTopUpAmountUsd: 10,
            questPollenRestricted: true,
        })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_paid_once";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

    const firstResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
    );
    const secondResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
    );

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            packBalance: number | null;
        }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.packBalance).toBe(11);
    expect(
        (
            await db
                .select()
                .from(userTable)
                .where(eq(userTable.id, user.id))
                .get()
        )?.questPollenRestricted,
    ).toBe(false);
    expect(attempt?.status).toBe("paid");
    expect(attempt?.failureReason).toBeNull();
});

test("POST /api/webhooks/stripe credits auto top-up by pack and service-fee lines", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe");
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ packBalance: 1, autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_paid_updated_pricing";
    const serviceFeeCents = calculateServiceFeeCents(10 * 100);
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

    const response = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id, {
            lines: {
                object: "list",
                has_more: false,
                url: `/v1/invoices/${invoiceId}/lines`,
                data: [
                    {
                        id: "il_pack",
                        object: "line_item",
                        amount: 1000,
                        amount_excluding_tax: 1000,
                        currency: "usd",
                        metadata: {
                            line_type: POLLEN_PACK_LINE_TYPE,
                        },
                    },
                    {
                        id: "il_service_fee",
                        object: "line_item",
                        amount: serviceFeeCents,
                        amount_excluding_tax: serviceFeeCents,
                        currency: "usd",
                        metadata: {
                            line_type: SERVICE_FEE_LINE_TYPE,
                            serviceFeeCents: String(serviceFeeCents),
                        },
                    },
                ],
            },
        }),
    );

    expect(response.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.packBalance).toBe(11);
    expect(attempt?.status).toBe("paid");
    expect(attempt?.failureReason).toBeNull();
});

test("POST /api/webhooks/stripe credits payment_succeeded auto top-up invoices", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe");
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ packBalance: 1, autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_payment_succeeded";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

    const response = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_succeeded",
            invoiceId,
            user.id,
        ),
    );

    expect(response.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ status: string }>();

    expect(updatedUser?.packBalance).toBe(11);
    expect(attempt?.status).toBe("paid");
});

test("POST /api/webhooks/stripe credits once when paid and payment_succeeded both arrive", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ packBalance: 1, autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_both_success_events";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

    const paidResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
    );
    const succeededResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_succeeded",
            invoiceId,
            user.id,
        ),
    );

    expect(paidResponse.status).toBe(200);
    expect(succeededResponse.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    expect(updatedUser?.packBalance).toBe(11);
    // Each outcome reaches stripe_event, keyed by the invoice.
    expect(
        mocks.tinybird.state.stripeEvents.map((e) => [
            e.event_type,
            e.session_id,
            e.user_id,
            e.amount_cents,
            e.payment_status,
        ]),
    ).toEqual([
        ["invoice.paid", invoiceId, user.id, 1065, "credited"],
        [
            "invoice.payment_succeeded",
            invoiceId,
            user.id,
            1065,
            "invoice already credited",
        ],
    ]);
});

test("creditAutoTopUpInvoice credits once for concurrent calls in the same millisecond", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe");
    const userId = await getSeededUserId();
    await env.DB.prepare("UPDATE user SET pack_balance = 1 WHERE id = ?")
        .bind(userId)
        .run();

    const invoiceId = "in_concurrent_credit";
    await insertAutoTopUpAttempt({ userId, invoiceId });
    const invoice = createAutoTopUpInvoiceEvent(
        "invoice.paid",
        invoiceId,
        userId,
    ).data.object as unknown as Stripe.Invoice;

    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const results = await Promise.all([
        creditAutoTopUpInvoice(env, invoice),
        creditAutoTopUpInvoice(env, invoice),
    ]);
    vi.restoreAllMocks();

    const updatedUser = await env.DB.prepare(
        "SELECT pack_balance AS packBalance FROM user WHERE id = ?",
    )
        .bind(userId)
        .first<{ packBalance: number | null }>();
    expect(updatedUser?.packBalance).toBe(11);
    expect(results.filter((result) => result.credited)).toHaveLength(1);
});

test.for([
    {
        name: "amount",
        invoiceId: "in_amount_mismatch",
        overrides: { amount_paid: 1000 },
        expectedReason: "verification mismatch: amount mismatch",
    },
    {
        name: "currency",
        invoiceId: "in_currency_mismatch",
        overrides: { currency: "eur" },
        expectedReason: "verification mismatch: currency mismatch",
    },
])(
    "POST /api/webhooks/stripe rejects auto top-up invoice with $name mismatch",
    async ({ invoiceId, overrides, expectedReason }, {
        sessionToken,
        mocks,
    }) => {
        void sessionToken;
        await mocks.enable("tinybird");
        const db = drizzle(env.DB);
        const [user] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .limit(1);

        expect(user).toBeTruthy();
        if (!user) throw new Error("Expected seeded test user");

        await db
            .update(userTable)
            .set({
                packBalance: 1,
                autoTopUpEnabled: true,
                autoTopUpAmountUsd: 10,
            })
            .where(eq(userTable.id, user.id));
        await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

        const response = await postSignedStripeWebhook(
            createAutoTopUpInvoiceEvent(
                "invoice.paid",
                invoiceId,
                user.id,
                overrides,
            ),
        );
        expect(response.status).toBe(200);

        const updatedUser = await env.DB.prepare(
            `SELECT pack_balance AS packBalance
            FROM user
            WHERE id = ?`,
        )
            .bind(user.id)
            .first<{ packBalance: number | null }>();
        const attempt = await env.DB.prepare(
            `SELECT status, failure_reason AS failureReason
            FROM stripe_auto_top_up_attempt
            WHERE stripe_invoice_id = ?`,
        )
            .bind(invoiceId)
            .first<{ status: string; failureReason: string | null }>();

        expect(updatedUser?.packBalance).toBe(1);
        expect(attempt?.status).toBe("failed");
        expect(attempt?.failureReason).toContain(expectedReason);
        // Not credited, with the reason.
        expect(mocks.tinybird.state.stripeEvents).toMatchObject([
            {
                event_type: "invoice.paid",
                session_id: invoiceId,
                payment_status: expectedReason.replace(
                    "verification mismatch: ",
                    "",
                ),
            },
        ]);
    },
);

test("POST /api/webhooks/stripe does not let payment_failed reopen a paid auto top-up invoice", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const invoiceId = "in_paid_then_failed";
    const now = Date.now();
    await env.DB.prepare(
        `UPDATE user
            SET pack_balance = 16,
                auto_top_up_enabled = 1,
                auto_top_up_amount_usd = 10
            WHERE id = ?`,
    )
        .bind(user.id)
        .run();
    await insertAutoTopUpAttempt({
        id: "attempt_paid_then_failed",
        userId: user.id,
        invoiceId,
        status: "paid",
        completedAt: now,
    });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "paid",
        amount_due: 1000,
        amount_paid: 1000,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const paymentFailedResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            user.id,
        ),
    );
    expect(paymentFailedResponse.status).toBe(200);

    const paidRedeliveryResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
    );
    expect(paidRedeliveryResponse.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            packBalance: number | null;
        }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.packBalance).toBe(16);
    expect(attempt?.status).toBe("paid");
    expect(attempt?.failureReason).toBeNull();
});

test.for([false, true])(
    "declined auto top-up can be re-enabled without waiting (void first: %s)",
    async (voidFirst, { sessionToken, mocks }) => {
        await mocks.enable("stripe", "tinybird");
        const userId = await getSeededUserId();
        const customer = mockCustomer("cus_manual_reenable");
        customer.invoice_settings.default_payment_method = "pm_manual_reenable";
        mocks.stripe.state.customers.push(customer);
        mocks.stripe.state.paymentMethods.push(
            mockCardPaymentMethod("pm_manual_reenable", customer.id),
        );
        await env.DB.prepare(
            "UPDATE user SET auto_top_up_enabled = 1, auto_top_up_amount_usd = 10, pack_balance = 1, stripe_customer_id = ? WHERE id = ?",
        )
            .bind(customer.id, userId)
            .run();
        const invoiceId = "in_manual_reenable";
        await insertAutoTopUpAttempt({ userId, invoiceId });
        mocks.stripe.state.invoices.push({
            id: invoiceId,
            object: "invoice",
            customer: customer.id,
            status: voidFirst ? "void" : "open",
            amount_due: 1000,
            amount_paid: 0,
            currency: "usd",
        });
        if (voidFirst) {
            expect(
                (
                    await postSignedStripeWebhook(
                        createAutoTopUpInvoiceEvent(
                            "invoice.voided",
                            invoiceId,
                            userId,
                        ),
                    )
                ).status,
            ).toBe(200);
        }
        const declined = createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            userId,
        );
        expect((await postSignedStripeWebhook(declined)).status).toBe(200);
        const disabledTrigger = await SELF.fetch(
            `${base}/auto-top-up/trigger`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${env.PLN_ENTER_TOKEN}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ userId, environment: env.ENVIRONMENT }),
            },
        );
        expect(await disabledTrigger.json()).toEqual({
            status: "skipped",
            reason: "auto top-up disabled",
        });
        expect(mocks.stripe.state.invoices).toHaveLength(1);
        const reenable = await SELF.fetch(`${base}/auto-top-up`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({ enabled: true, packAmountUsd: 10 }),
        });
        expect(reenable.status).toBe(200);
        // A duplicate old failure must not reverse the customer's explicit choice.
        expect((await postSignedStripeWebhook(declined)).status).toBe(200);
        const next = await SELF.fetch(`${base}/auto-top-up/trigger`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.PLN_ENTER_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ userId, environment: env.ENVIRONMENT }),
        });
        expect(next.status).toBe(200);
        expect(await next.json()).toMatchObject({ status: "created" });
        expect(mocks.stripe.state.invoices).toHaveLength(2);
    },
);

test("payment_failed keeps a 3DS invoice open and auto top-up enabled", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    await env.DB.prepare(
        "UPDATE user SET auto_top_up_enabled = 1, auto_top_up_amount_usd = 10 WHERE id = ?",
    )
        .bind(userId)
        .run();
    const invoiceId = "in_webhook_3ds";
    await insertAutoTopUpAttempt({ userId, invoiceId });
    // The retrieve endpoint returns the expanded PaymentIntent supplied here.
    const invoice = {
        id: invoiceId,
        object: "invoice" as const,
        customer: "cus_webhook",
        status: "open",
        amount_due: 1000,
        amount_paid: 0,
        currency: "usd",
        payments: {
            data: [
                {
                    payment: {
                        payment_intent: {
                            id: "pi_3ds",
                            object: "payment_intent",
                            status: "requires_action",
                        },
                    },
                },
            ],
        },
    };
    mocks.stripe.state.invoices.push(invoice);
    expect(
        (
            await postSignedStripeWebhook(
                createAutoTopUpInvoiceEvent(
                    "invoice.payment_failed",
                    invoiceId,
                    userId,
                ),
            )
        ).status,
    ).toBe(200);
    const user = await env.DB.prepare(
        "SELECT auto_top_up_enabled AS enabled FROM user WHERE id = ?",
    )
        .bind(userId)
        .first<{ enabled: number }>();
    const attempt = await env.DB.prepare(
        "SELECT status FROM stripe_auto_top_up_attempt WHERE stripe_invoice_id = ?",
    )
        .bind(invoiceId)
        .first<{ status: string }>();
    expect(user?.enabled).toBe(1);
    expect(attempt?.status).toBe("pending");
    expect(invoice.status).toBe("open");
    expect(
        mocks.stripe.state.requests.some((request) =>
            request.path.endsWith("/void"),
        ),
    ).toBe(false);
});

test("POST /api/webhooks/stripe disables auto top-up on the first declined invoice", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_declined_retrying";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });
    mocks.stripe.state.paymentIntents.push({
        id: "pi_requires_payment_method",
        object: "payment_intent",
        status: "requires_payment_method",
    });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "open",
        amount_due: 1000,
        amount_paid: 0,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const response = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            user.id,
            { payment_intent: "pi_requires_payment_method" },
        ),
    );
    expect(response.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT auto_top_up_enabled AS autoTopUpEnabled
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{
            autoTopUpEnabled: number | boolean | null;
        }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason, completed_at AS completedAt
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{
            status: string;
            failureReason: string | null;
            completedAt: number | null;
        }>();

    expect(updatedUser?.autoTopUpEnabled).toBe(0);
    expect(attempt?.status).toBe("failed");
    expect(attempt?.failureReason).toContain(
        "Stripe could not charge the default payment method.",
    );
    expect(attempt?.completedAt).toBeTypeOf("number");
    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "POST" &&
                request.path === `/v1/invoices/${invoiceId}/void`,
        ),
    ).toBe(true);
    expect(
        mocks.stripe.state.invoices.find((invoice) => invoice.id === invoiceId)
            ?.status,
    ).toBe("void");
});

test.for([
    { type: "invoice.voided", invoiceId: "in_terminal_voided" },
    {
        type: "invoice.marked_uncollectible",
        invoiceId: "in_terminal_uncollectible",
    },
] as const)(
    "POST /api/webhooks/stripe records $type without disabling auto top-up",
    async ({ type, invoiceId }, { sessionToken }) => {
        void sessionToken;

        const db = drizzle(env.DB);
        const [user] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .limit(1);

        expect(user).toBeTruthy();
        if (!user) throw new Error("Expected seeded test user");

        await db
            .update(userTable)
            .set({ autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
            .where(eq(userTable.id, user.id));

        await insertAutoTopUpAttempt({ userId: user.id, invoiceId });

        const response = await postSignedStripeWebhook(
            createAutoTopUpInvoiceEvent(type, invoiceId, user.id),
        );
        expect(response.status).toBe(200);

        const updatedUser = await env.DB.prepare(
            `SELECT auto_top_up_enabled AS autoTopUpEnabled
            FROM user
            WHERE id = ?`,
        )
            .bind(user.id)
            .first<{ autoTopUpEnabled: number | boolean | null }>();
        const attempt = await env.DB.prepare(
            `SELECT status, failure_reason AS failureReason
            FROM stripe_auto_top_up_attempt
            WHERE stripe_invoice_id = ?`,
        )
            .bind(invoiceId)
            .first<{ status: string; failureReason: string | null }>();

        expect(updatedUser?.autoTopUpEnabled).toBe(1);
        expect(attempt?.status).toBe("failed");
        expect(attempt?.failureReason).toContain(
            "Stripe invoice can no longer be collected.",
        );
    },
);

test("POST /api/webhooks/stripe deletes draft failed auto top-up invoices", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_failed_draft";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "draft",
        amount_due: 1000,
        amount_paid: 0,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const response = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            user.id,
            { status: "draft" },
        ),
    );
    expect(response.status).toBe(200);

    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "DELETE" &&
                request.path === `/v1/invoices/${invoiceId}`,
        ),
    ).toBe(true);
    expect(
        mocks.stripe.state.requests.some(
            (request) => request.path === `/v1/invoices/${invoiceId}/void`,
        ),
    ).toBe(false);
    expect(
        mocks.stripe.state.invoices.some((invoice) => invoice.id === invoiceId),
    ).toBe(false);
});

test("POST /api/webhooks/stripe still credits paid invoice after payment_failed race", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ packBalance: 1, autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_paid_after_failed_race";
    await insertAutoTopUpAttempt({ userId: user.id, invoiceId });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "paid",
        amount_due: 1000,
        amount_paid: 1000,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const failedResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            user.id,
        ),
    );
    const paidResponse = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent("invoice.paid", invoiceId, user.id),
    );

    expect(failedResponse.status).toBe(200);
    expect(paidResponse.status).toBe(200);
    expect(
        mocks.stripe.state.requests.some(
            (request) => request.path === `/v1/invoices/${invoiceId}/void`,
        ),
    ).toBe(false);

    const updatedUser = await env.DB.prepare(
        `SELECT pack_balance AS packBalance
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ packBalance: number | null }>();
    const attempt = await env.DB.prepare(
        `SELECT status, failure_reason AS failureReason
        FROM stripe_auto_top_up_attempt
        WHERE stripe_invoice_id = ?`,
    )
        .bind(invoiceId)
        .first<{ status: string; failureReason: string | null }>();

    expect(updatedUser?.packBalance).toBe(11);
    expect(attempt?.status).toBe("paid");
    expect(attempt?.failureReason).toBeNull();
});

test("POST /api/webhooks/stripe payment_failed retry does not disable when attempt already paid", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    await db
        .update(userTable)
        .set({ autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
        .where(eq(userTable.id, user.id));

    const invoiceId = "in_paid_then_failed_retry";
    // Attempt is already paid. A late or out-of-order payment_failed delivery
    // must not disable the user.
    await insertAutoTopUpAttempt({
        userId: user.id,
        invoiceId,
        status: "paid",
        completedAt: Date.now() - 60_000,
    });
    mocks.stripe.state.invoices.push({
        id: invoiceId,
        object: "invoice",
        customer: "cus_webhook",
        status: "paid",
        amount_due: 1000,
        amount_paid: 1000,
        currency: "usd",
        metadata: {
            pollinations_user_id: user.id,
            pollinations_purpose: "auto_top_up",
        },
    });

    const response = await postSignedStripeWebhook(
        createAutoTopUpInvoiceEvent(
            "invoice.payment_failed",
            invoiceId,
            user.id,
        ),
    );
    expect(response.status).toBe(200);

    const updatedUser = await env.DB.prepare(
        `SELECT auto_top_up_enabled AS autoTopUpEnabled
        FROM user
        WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ autoTopUpEnabled: number | boolean | null }>();

    expect(updatedUser?.autoTopUpEnabled).toBe(1);
});

test("POST /api/webhooks/stripe rejects missing stripe-signature header", async () => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/webhooks/stripe",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ type: "checkout.session.completed" }),
        },
    );
    // Returns 400 (missing signature) or 500 (webhook secret not configured)
    // Both are valid rejections - the important thing is it doesn't process the event
    expect(response.status).toBeOneOf([400, 500]);
});

test("POST /api/webhooks/stripe rejects invalid stripe-signature header", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await worker.fetch(
        new Request(stripeWebhookUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "stripe-signature": "t=123,v1=invalid_signature",
            },
            body: JSON.stringify({
                type: "checkout.session.completed",
                data: "private-body",
            }),
        }),
        { ...env, STRIPE_WEBHOOK_SECRET: "test-only" },
        createExecutionContext(),
    );
    expect(response.status).toBe(400);
    expect(errors.mock.calls).toEqual([
        ["Webhook signature verification failed"],
    ]);
});

test("POST /api/webhooks/stripe accepts livemode mismatch without processing", async () => {
    const response = await postSignedStripeWebhook({
        id: "evt_live_mismatch",
        type: "checkout.session.completed",
        livemode: true,
        data: {
            object: {
                id: "cs_live_mismatch",
                object: "checkout.session",
                payment_status: "paid",
            },
        },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
});

test("POST /api/webhooks/stripe does not credit sessions without pack metadata", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id, packBalance: userTable.packBalance })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) {
        throw new Error("Expected seeded test user");
    }

    await db
        .update(userTable)
        .set({ packBalance: 0 })
        .where(eq(userTable.id, user.id));

    const checkoutEvent = {
        id: "evt_test_legacy_checkout",
        type: "checkout.session.completed",
        livemode: false,
        data: {
            object: {
                id: "cs_test_legacy_checkout",
                object: "checkout.session",
                metadata: {
                    userId: user.id,
                },
                payment_status: "paid",
                amount_subtotal: 500,
                amount_total: 500,
                currency: "usd",
                customer_email: "legacy@example.com",
                payment_method_types: ["card"],
            },
        },
    };

    const payload = JSON.stringify(checkoutEvent);

    const response = await SELF.fetch(stripeWebhookUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "stripe-signature": signStripeWebhookPayload(payload),
            cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: payload,
    });

    expect(response.status).toBe(200);

    const [updatedUser] = await db
        .select({ packBalance: userTable.packBalance })
        .from(userTable)
        .where(eq(userTable.id, user.id))
        .limit(1);

    expect(updatedUser?.packBalance).toBe(0);

    const processedEvent = await env.DB.prepare(
        `SELECT COUNT(*) AS count
        FROM stripe_checkout_credits
        WHERE session_id = 'cs_test_legacy_checkout'`,
    ).first<{ count: number }>();
    expect(processedEvent?.count).toBe(0);
});

test("POST /api/webhooks/stripe emits paid checkout.session.completed to Tinybird", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("tinybird");

    const db = drizzle(env.DB);
    const [user] = await db
        .select({ id: userTable.id })
        .from(userTable)
        .limit(1);

    expect(user).toBeTruthy();
    if (!user) throw new Error("Expected seeded test user");

    const pack = getPollenPackByAmount(10);
    expect(pack).toBeDefined();
    if (!pack) throw new Error("Expected $10 credit pack");

    await env.DB.prepare(
        "UPDATE user SET low_balance_notified_at = 1, quest_pollen_restricted = 1 WHERE id = ?",
    )
        .bind(user.id)
        .run();

    const response = await postSignedStripeWebhook({
        id: "evt_test_checkout_paid_emit",
        type: "checkout.session.completed",
        livemode: false,
        data: {
            object: {
                id: "cs_test_checkout_paid_emit",
                object: "checkout.session",
                payment_intent: "pi_test_checkout_paid_emit",
                metadata: { userId: user.id, packKey: pack.packKey },
                payment_status: "paid",
                amount_subtotal: pack.amountUsd * 100,
                amount_total: pack.amountUsd * 100,
                currency: "usd",
                customer_email: "buyer@example.com",
                payment_method_types: ["card", "link"],
            },
        },
    });
    expect(response.status).toBe(200);
    // Buying a pack records it and re-arms the running-low email.
    const credited = await env.DB.prepare(
        `SELECT last_pack_pollen AS lastPackPollen,
            low_balance_notified_at AS notifiedAt
        FROM user WHERE id = ?`,
    )
        .bind(user.id)
        .first<{ lastPackPollen: number | null; notifiedAt: number | null }>();
    expect(credited).toEqual({ lastPackPollen: 10, notifiedAt: null });
    expect(
        (
            await db
                .select()
                .from(userTable)
                .where(eq(userTable.id, user.id))
                .get()
        )?.questPollenRestricted,
    ).toBe(false);

    expect(mocks.tinybird.state.stripeEvents).toHaveLength(1);
    expect(mocks.tinybird.state.stripeEvents[0]).toMatchObject({
        event_id: "evt_test_checkout_paid_emit",
        event_type: "checkout.session.completed",
        session_id: "cs_test_checkout_paid_emit",
        amount_cents: pack.amountUsd * 100,
        currency: "usd",
        payment_status: "paid",
        payment_method: "unknown",
        payment_methods_offered: "card,link",
        livemode: 0,
    });
    // Only identifiers are stored, never the buyer's details.
    expect(
        JSON.parse(mocks.tinybird.state.stripeEvents[0].payload as string),
    ).toEqual({
        data: {
            object: {
                id: "cs_test_checkout_paid_emit",
                payment_intent: "pi_test_checkout_paid_emit",
                metadata: { packKey: pack.packKey },
                payment_details: {},
            },
        },
    });
    expect(mocks.tinybird.state.stripeEvents[0]).not.toHaveProperty(
        "customer_email",
    );
});

/** Post a paid p10 checkout whose card has the given save state. */
async function completeCheckoutWithCard(
    stripeState: MockStripeState,
    {
        id,
        allowRedisplay,
        existingDefault = null,
        expectedStatus = 200,
    }: {
        id: string;
        allowRedisplay: "always" | "limited";
        existingDefault?: string | null;
        expectedStatus?: number;
    },
) {
    const userId = await getSeededUserId();
    const customer = mockCustomer(`cus_${id}`);
    customer.invoice_settings.default_payment_method = existingDefault;
    const card = mockCardPaymentMethod(`pm_${id}`, customer.id);
    card.allow_redisplay = allowRedisplay;
    stripeState.customers.push(customer);
    stripeState.paymentMethods.push(card);
    stripeState.paymentIntents.push({
        id: `pi_${id}`,
        object: "payment_intent",
        status: "succeeded",
        payment_method: card.id,
    });

    const event = {
        id: `evt_${id}`,
        type: "checkout.session.completed",
        livemode: false,
        data: {
            object: {
                id: `cs_${id}`,
                object: "checkout.session",
                metadata: { userId, packKey: "p10" },
                payment_status: "paid",
                amount_subtotal: 1000,
                amount_total: 1000,
                currency: "usd",
                customer: customer.id,
                payment_intent: `pi_${id}`,
                payment_method_types: ["card"],
            },
        },
    };
    const response = await postSignedStripeWebhook(event);
    expect(response.status).toBe(expectedStatus);

    expect(
        stripeState.requests.some(
            (request) => request.path === `/v1/payment_methods/${card.id}`,
        ),
    ).toBe(true);
    return { customer, card, event };
}

function customerUpdates(stripeState: MockStripeState, customerId: string) {
    return stripeState.requests.filter(
        (request) =>
            request.method === "POST" &&
            request.path === `/v1/customers/${customerId}`,
    );
}

test("POST /api/webhooks/stripe makes a card saved at checkout the default", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const { customer, card } = await completeCheckoutWithCard(
        mocks.stripe.state,
        { id: "checkout_save_default", allowRedisplay: "always" },
    );

    expect(customer.invoice_settings.default_payment_method).toBe(card.id);
});

test("POST /api/webhooks/stripe keeps an existing default card", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const { customer } = await completeCheckoutWithCard(mocks.stripe.state, {
        id: "checkout_save_existing",
        allowRedisplay: "always",
        existingDefault: "pm_existing_default",
    });

    expect(
        mocks.stripe.state.requests.some(
            (request) =>
                request.method === "GET" &&
                request.path === `/v1/customers/${customer.id}`,
        ),
    ).toBe(true);
    expect(customerUpdates(mocks.stripe.state, customer.id)).toHaveLength(0);
    expect(customer.invoice_settings.default_payment_method).toBe(
        "pm_existing_default",
    );
});

test("POST /api/webhooks/stripe does not default a card the buyer did not save", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");

    const { customer } = await completeCheckoutWithCard(mocks.stripe.state, {
        id: "checkout_not_saved",
        allowRedisplay: "limited",
    });

    expect(customerUpdates(mocks.stripe.state, customer.id)).toHaveLength(0);
    expect(customer.invoice_settings.default_payment_method).toBeNull();
});

test("checkout card update retries without crediting twice", async ({
    sessionToken,
    mocks,
}) => {
    expect(sessionToken).toBeTruthy();
    await mocks.enable("stripe", "tinybird");
    mocks.stripe.state.failCustomerUpdates = true;

    const { customer, card, event } = await completeCheckoutWithCard(
        mocks.stripe.state,
        {
            id: "checkout_default_retry",
            allowRedisplay: "always",
            expectedStatus: 500,
        },
    );
    const credit = () =>
        env.DB.prepare(
            "SELECT COUNT(*) AS count FROM stripe_checkout_credits WHERE session_id = ?",
        )
            .bind("cs_checkout_default_retry")
            .first<{ count: number }>();
    expect((await credit())?.count).toBe(1);
    expect(customer.invoice_settings.default_payment_method).toBeNull();

    mocks.stripe.state.failCustomerUpdates = false;
    expect((await postSignedStripeWebhook(event)).status).toBe(200);
    expect((await credit())?.count).toBe(1);
    expect(customer.invoice_settings.default_payment_method).toBe(card.id);
});

test("POST /api/webhooks/stripe charge.succeeded enriches Tinybird with card issuer and Radar score", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");

    const chargeEvent = {
        id: "evt_test_charge_succeeded",
        type: "charge.succeeded",
        livemode: false,
        data: {
            object: {
                id: "ch_test_charge_succeeded",
                object: "charge",
                amount: 1000,
                currency: "usd",
                status: "succeeded",
                billing_details: { email: "buyer@example.com" },
                payment_method_details: {
                    type: "card",
                    card: {
                        fingerprint: "fp_test_charge_succeeded",
                        brand: "visa",
                        country: "CZ",
                        network: "visa",
                    },
                },
                outcome: { risk_level: "normal", risk_score: 21 },
            },
        },
    };

    const response = await postSignedStripeWebhook(chargeEvent);
    expect(response.status).toBe(200);

    expect(mocks.tinybird.state.stripeEvents).toHaveLength(1);
    expect(mocks.tinybird.state.stripeEvents[0]).toMatchObject({
        event_type: "charge.succeeded",
        event_id: "evt_test_charge_succeeded",
        session_id: "ch_test_charge_succeeded",
        amount_cents: 1000,
        currency: "usd",
        card_country: "CZ",
        card_brand: "visa",
        card_network: "visa",
        risk_level: "normal",
        risk_score: 21,
        payment_method_raw: "card",
        livemode: 0,
    });
});

test("POST /api/webhooks/stripe charge.succeeded records the gate fingerprint without crediting checkout", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    expect(sessionToken).toBeTruthy();
    const userId = await getSeededUserId();

    const creditsBefore = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM stripe_checkout_credits",
    ).first<{ count: number }>();

    const response = await postSignedStripeWebhook({
        id: "evt_test_charge_no_d1",
        type: "charge.succeeded",
        livemode: false,
        data: {
            object: {
                id: "ch_test_charge_no_d1",
                object: "charge",
                amount: 500,
                currency: "usd",
                status: "succeeded",
                customer: "cus_test_charge_no_d1",
                payment_intent: "pi_test_charge_no_d1",
                metadata: { userId },
                billing_details: { email: "buyer@example.com" },
                payment_method_details: {
                    type: "card",
                    card: {
                        fingerprint: "fp_test_charge_no_d1",
                        brand: "visa",
                        country: "US",
                        network: "visa",
                    },
                },
                outcome: { risk_level: "normal", risk_score: 5 },
            },
        },
    });
    expect(response.status).toBe(200);

    const after = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM stripe_checkout_credits",
    ).first<{ count: number }>();
    expect(after?.count).toBe(creditsBefore?.count);

    // Successful cards feed the new-card gate too, so a tester rotating
    // working stolen cards locks the gate like one rotating declined cards.
    const [attempt] = await drizzle(env.DB)
        .select({
            userId: stripeCardFingerprintAttemptTable.userId,
            cardFingerprint: stripeCardFingerprintAttemptTable.cardFingerprint,
        })
        .from(stripeCardFingerprintAttemptTable)
        .where(
            eq(
                stripeCardFingerprintAttemptTable.eventId,
                "evt_test_charge_no_d1",
            ),
        );
    expect(attempt).toEqual({
        userId,
        cardFingerprint: "fp_test_charge_no_d1",
    });
});

test("POST /api/webhooks/stripe payment_intent.payment_failed records latest charge fingerprint", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    expect(sessionToken).toBeTruthy();
    const userId = await getSeededUserId();

    mocks.stripe.state.paymentIntents.push({
        id: "pi_test_failed_card_gate",
        object: "payment_intent",
        status: "requires_payment_method",
        amount: 500,
        currency: "usd",
        metadata: { userId },
        payment_method_types: ["card"],
        receipt_email: "buyer@example.com",
        latest_charge: {
            id: "ch_test_failed_card_gate",
            object: "charge",
            amount: 500,
            currency: "usd",
            status: "failed",
            customer: "cus_test_failed_card_gate",
            payment_intent: "pi_test_failed_card_gate",
            metadata: { userId },
            billing_details: { email: "buyer@example.com" },
            payment_method_details: {
                type: "card",
                card: {
                    fingerprint: "fp_test_failed_card_gate",
                    brand: "visa",
                    country: "US",
                    network: "visa",
                },
            },
            outcome: { risk_level: "elevated", risk_score: 61 },
        },
    });

    const response = await postSignedStripeWebhook({
        id: "evt_test_failed_card_gate",
        type: "payment_intent.payment_failed",
        livemode: false,
        data: {
            object: {
                id: "pi_test_failed_card_gate",
                object: "payment_intent",
                status: "requires_payment_method",
                amount: 500,
                currency: "usd",
                metadata: { userId },
                payment_method_types: ["card"],
                receipt_email: "buyer@example.com",
            },
        },
    });
    expect(response.status).toBe(200);

    const [attempt] = await drizzle(env.DB)
        .select({
            userId: stripeCardFingerprintAttemptTable.userId,
            cardFingerprint: stripeCardFingerprintAttemptTable.cardFingerprint,
            createdAt: stripeCardFingerprintAttemptTable.createdAt,
        })
        .from(stripeCardFingerprintAttemptTable)
        .where(
            eq(
                stripeCardFingerprintAttemptTable.eventId,
                "evt_test_failed_card_gate",
            ),
        )
        .limit(1);

    expect(attempt).toMatchObject({
        userId,
        cardFingerprint: "fp_test_failed_card_gate",
    });
    expect(attempt?.createdAt).toBeInstanceOf(Date);
});

test("POST /api/webhooks/stripe emits checkout.session.async_payment_failed to Tinybird", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");

    // Delayed-payment methods (BR Pix, EU SEPA) surface failure via
    // checkout.session.async_payment_failed — exercise the dedicated handler.
    const failedEvent = {
        id: "evt_test_async_failed",
        type: "checkout.session.async_payment_failed",
        livemode: false,
        data: {
            object: {
                id: "cs_test_async_failed",
                object: "checkout.session",
                amount_total: 429,
                currency: "eur",
                payment_status: "unpaid",
                payment_method_types: ["sepa_debit"],
                metadata: { userId: "u_test" },
                customer_email: "buyer@example.com",
            },
        },
    };

    const response = await postSignedStripeWebhook(failedEvent);
    expect(response.status).toBe(200);

    expect(mocks.tinybird.state.stripeEvents).toHaveLength(1);
    expect(mocks.tinybird.state.stripeEvents[0]).toMatchObject({
        event_id: "evt_test_async_failed",
        event_type: "checkout.session.async_payment_failed",
        session_id: "cs_test_async_failed",
        user_id: "u_test",
        amount_cents: 429,
        currency: "eur",
        payment_status: "unpaid",
        payment_method: "unknown",
        payment_methods_offered: "sepa_debit",
        livemode: 0,
    });
});

test("POST /api/webhooks/stripe emits checkout.session.expired to Tinybird without payment_methods_offered", async ({
    mocks,
}) => {
    await mocks.enable("tinybird");

    // Expired sessions serialize a hardcoded "expired" status and omit
    // payment_methods_offered (unlike the completed/async handlers).
    const expiredEvent = {
        id: "evt_test_expired",
        type: "checkout.session.expired",
        livemode: false,
        data: {
            object: {
                id: "cs_test_expired",
                object: "checkout.session",
                amount_total: 429,
                currency: "eur",
                payment_status: "unpaid",
                payment_method_types: ["card"],
                metadata: { userId: "u_test" },
                customer_email: "buyer@example.com",
            },
        },
    };

    const response = await postSignedStripeWebhook(expiredEvent);
    expect(response.status).toBe(200);

    expect(mocks.tinybird.state.stripeEvents).toHaveLength(1);
    const emitted = mocks.tinybird.state.stripeEvents[0];
    expect(emitted).toMatchObject({
        event_id: "evt_test_expired",
        event_type: "checkout.session.expired",
        session_id: "cs_test_expired",
        user_id: "u_test",
        amount_cents: 429,
        currency: "eur",
        payment_status: "expired",
        payment_method: "unknown",
        livemode: 0,
    });
    // Exact serialization: the expired handler does not emit the offered
    // payment methods, so the shared mapper must not synthesize them here.
    expect(emitted.payment_methods_offered).toBe("");
});

test("GET /api/stripe/checkout/p5?return=top-up returns to the standalone page", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const response = await SELF.fetch(
        `${base}/checkout/p5?return=top-up&redirect=${encodeURIComponent("https://app.example/chat")}`,
        {
            method: "GET",
            headers: { cookie: `better-auth.session_token=${sessionToken}` },
            redirect: "manual",
        },
    );
    expect(response.status).toBe(302);

    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    const successUrl = new URL(String(body?.success_url));
    expect(successUrl.origin).toBe(new URL(env.STRIPE_SUCCESS_URL).origin);
    expect(successUrl.pathname).toBe("/top-up");
    expect(successUrl.searchParams.get("redirect")).toBe(
        "https://app.example/chat",
    );
    expect(successUrl.searchParams.get("pack")).toBe("p5");
    expect(successUrl.searchParams.get("stripe_success")).toBe("true");
    expect(new URL(String(body?.cancel_url)).pathname).toBe("/top-up");
});

test("GET /api/stripe/checkout/p5 returns to Credits for any other return value", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    for (const value of ["/top-up", "https://evil.example/x", "elsewhere"]) {
        mocks.stripe.state.requests.length = 0;
        const response = await SELF.fetch(
            `${base}/checkout/p5?return=${encodeURIComponent(value)}`,
            {
                method: "GET",
                headers: {
                    cookie: `better-auth.session_token=${sessionToken}`,
                },
                redirect: "manual",
            },
        );
        expect(response.status).toBe(302);
        const body = mocks.stripe.state.requests.find(
            (request) => request.path === "/v1/checkout/sessions",
        )?.body;
        for (const target of [body?.success_url, body?.cancel_url]) {
            const url = new URL(String(target));
            expect(url.origin, value).toBe(
                new URL(env.STRIPE_SUCCESS_URL).origin,
            );
            expect(url.pathname, value).toBe("/pollen");
        }
    }
});

test("GET /api/stripe/checkout skips 3DS for a returning buyer on a pack of $10 or more", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    const purchase = {
        sessionId: "cs_prior_purchase",
        eventId: "evt_prior_purchase",
        eventType: "checkout.session.completed",
        userId,
        pollenCredited: 10,
        createdAt: new Date(),
    };
    await drizzle(env.DB)
        .insert(stripeCheckoutCreditsTable)
        .values([
            purchase,
            // A refunded automatic top-up does not undo the checkout.
            {
                ...purchase,
                sessionId: "reversal:auto:in_prior:re_prior",
                eventId: "evt_prior_refund",
                eventType: "refund.created",
                pollenCredited: -10,
            },
        ]);

    for (const [packKey, expected] of [
        ["p10", undefined],
        ["p5", "any"],
    ] as const) {
        mocks.stripe.state.requests.length = 0;
        const response = await SELF.fetch(`${base}/checkout/${packKey}`, {
            method: "GET",
            headers: { cookie: `better-auth.session_token=${sessionToken}` },
            redirect: "manual",
        });
        expect(response.status).toBe(302);
        const body = mocks.stripe.state.requests.find(
            (request) => request.path === "/v1/checkout/sessions",
        )?.body;
        expect(
            body?.["payment_method_options[card][request_three_d_secure]"],
            packKey,
        ).toBe(expected);
    }
});

async function startWalletCheckout(packKey: string, cookie: string) {
    return SELF.fetch(`${base}/checkout/${packKey}/session`, {
        method: "POST",
        headers: { cookie },
    });
}

function checkoutSessionRequests(stripeState: MockStripeState) {
    return stripeState.requests.filter(
        (request) =>
            request.method === "POST" &&
            request.path === "/v1/checkout/sessions",
    );
}

test("wallet and hosted checkout create the same session apart from how Stripe returns the buyer", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const cookie = `better-auth.session_token=${sessionToken}`;

    const hosted = await SELF.fetch(`${base}/checkout/p5?return=top-up`, {
        headers: { cookie },
        redirect: "manual",
    });
    expect(hosted.status).toBe(302);
    const wallet = await SELF.fetch(
        `${base}/checkout/p5/session?return=top-up`,
        { method: "POST", headers: { cookie } },
    );
    expect(wallet.status).toBe(200);
    expect(await wallet.json()).toEqual({
        clientSecret: "cs_mock_2_secret_mock",
        sessionId: "cs_mock_2",
        publishableKey: env.STRIPE_PUBLISHABLE_KEY,
    });

    const [hostedBody, walletBody] = checkoutSessionRequests(
        mocks.stripe.state,
    ).map((request) => request.body);
    const { success_url, cancel_url, ...hostedShared } = hostedBody ?? {};
    const { ui_mode, return_url, ...walletShared } = walletBody ?? {};
    expect(walletShared).toEqual(hostedShared);
    expect(hostedShared.payment_method_configuration).toBe(stripePmcId);
    expect(hostedShared["payment_method_types[0]"]).toBeUndefined();
    expect(
        hostedShared["saved_payment_method_options[payment_method_save]"],
    ).toBe("enabled");
    expect(ui_mode).toBe("elements");
    // Redirect-based methods come back to the same page as hosted success.
    expect(return_url).toBe(success_url);
    expect(return_url).toContain("session_id={CHECKOUT_SESSION_ID}");
    expect(new URL(String(return_url)).pathname).toBe("/top-up");
    expect(cancel_url).toContain("stripe_canceled=true");
});

test("POST /api/stripe/checkout/:packKey/session requires a signed-in buyer who is not banned", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");

    const signedOut = await startWalletCheckout("p5", "");
    expect(signedOut.status).toBe(401);
    expect(
        (
            await startWalletCheckout(
                "invalid",
                `better-auth.session_token=${sessionToken}`,
            )
        ).status,
    ).toBe(400);

    const userId = await getSeededUserId();
    await drizzle(env.DB)
        .update(userTable)
        .set({ banned: true })
        .where(eq(userTable.id, userId));
    const banned = await startWalletCheckout(
        "p5",
        `better-auth.session_token=${sessionToken}`,
    );
    expect(banned.status).toBe(403);
    expect(checkoutSessionRequests(mocks.stripe.state)).toHaveLength(0);
});

test("GET /api/stripe/checkout/sessions/:id reports credited amount from D1", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    await drizzle(env.DB).insert(stripeCheckoutCreditsTable).values({
        sessionId: "cs_credited",
        eventId: "evt_credited",
        eventType: "checkout.session.completed",
        userId,
        pollenCredited: 10,
        createdAt: new Date(),
    });

    const response = await SELF.fetch(`${base}/checkout/sessions/cs_credited`, {
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "credited", pollen: 10 });
    // A credited session never needs a Stripe round trip.
    expect(mocks.stripe.state.requests).toHaveLength(0);
});

test("GET /api/stripe/checkout/sessions/:id is pending until credited, unless expired or failed", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    // Paid but not credited yet, a bank payment still settling or waiting
    // on authentication, or one the bank refused after Checkout completed.
    const cases = [
        { id: "cs_open", status: "open", expected: "pending" },
        { id: "cs_expired", status: "expired", expected: "expired" },
        {
            id: "cs_paid",
            status: "complete",
            payment_status: "paid",
            expected: "pending",
        },
        { id: "cs_processing", status: "complete", expected: "pending" },
        {
            id: "cs_settling",
            status: "complete",
            payment: "processing",
            expected: "pending",
        },
        {
            id: "cs_authenticating",
            status: "complete",
            payment: "requires_action",
            expected: "pending",
        },
        {
            id: "cs_refused",
            status: "complete",
            payment: "requires_payment_method",
            expected: "failed",
        },
        {
            id: "cs_canceled",
            status: "complete",
            payment: "canceled",
            expected: "failed",
        },
    ] as const;
    for (const item of cases) {
        const paymentIntent =
            "payment" in item ? `pi_${item.id.slice(3)}` : null;
        if ("payment" in item && paymentIntent) {
            mocks.stripe.state.paymentIntents.push({
                id: paymentIntent,
                object: "payment_intent",
                status: item.payment,
            });
        }
        mocks.stripe.state.checkoutSessions.push({
            id: item.id,
            object: "checkout.session",
            mode: "payment",
            customer: "cus_status",
            url: null,
            status: item.status,
            payment_status:
                "payment_status" in item ? item.payment_status : "unpaid",
            payment_intent: paymentIntent,
            metadata: { userId },
        });
    }

    for (const item of cases) {
        const response = await SELF.fetch(
            `${base}/checkout/sessions/${item.id}`,
            {
                headers: {
                    cookie: `better-auth.session_token=${sessionToken}`,
                },
            },
        );
        expect(response.status, item.id).toBe(200);
        expect(await response.json(), item.id).toEqual({
            status: item.expected,
        });
    }
});

test("GET /api/stripe/checkout/sessions/:id hides other buyers' and unknown sessions", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    mocks.stripe.state.checkoutSessions.push({
        id: "cs_someone_else",
        object: "checkout.session",
        mode: "payment",
        customer: "cus_other",
        url: null,
        status: "complete",
        payment_status: "paid",
        metadata: { userId: "another-user" },
    });

    const cookie = `better-auth.session_token=${sessionToken}`;
    for (const id of ["cs_someone_else", "cs_missing", "not_a_session"]) {
        const response = await SELF.fetch(`${base}/checkout/sessions/${id}`, {
            headers: { cookie },
        });
        expect(response.status, id).toBe(404);
    }
    const signedOut = await SELF.fetch(
        `${base}/checkout/sessions/cs_someone_else`,
    );
    expect(signedOut.status).toBe(401);
});

test("GET /api/stripe/billing lists saved payment methods and the customer's billing details", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    const customer = {
        ...mockCustomer("cus_billing_view", "anna@example.com"),
        name: "Anna Schmidt",
        business_name: "Acme OÜ",
        address: {
            line1: "Tartu mnt 1",
            line2: null,
            city: "Tallinn",
            state: null,
            postal_code: "10115",
            country: "EE",
        },
        invoice_settings: { default_payment_method: "pm_default" },
    };
    mocks.stripe.state.customers.push(customer);
    await drizzle(env.DB)
        .update(userTable)
        .set({ stripeCustomerId: customer.id })
        .where(eq(userTable.id, userId));
    mocks.stripe.state.paymentMethods.push(
        {
            ...mockCardPaymentMethod("pm_apple", customer.id),
            card: {
                brand: "mastercard",
                last4: "4444",
                exp_month: 3,
                exp_year: 2028,
                wallet: { type: "apple_pay" },
            },
        },
        mockCardPaymentMethod("pm_default", customer.id),
    );
    mocks.stripe.state.taxIds.push({
        id: "txi_1",
        object: "tax_id",
        customer: customer.id,
        type: "eu_vat",
        value: "EE102030405",
        verification: { status: "verified" },
    });

    const response = await SELF.fetch(`${base}/billing`, {
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
    });
    expect(response.status).toBe(200);
    const billing = (await response.json()) as {
        paymentMethods: Record<string, unknown>[];
        billingDetails: Record<string, unknown>;
    };
    expect(billing.paymentMethods).toEqual([
        expect.objectContaining({
            id: "pm_default",
            brand: "visa",
            last4: "4242",
            isDefault: true,
            wallet: null,
        }),
        expect.objectContaining({
            id: "pm_apple",
            brand: "mastercard",
            expMonth: 3,
            expYear: 2028,
            wallet: "apple_pay",
            isDefault: false,
        }),
    ]);
    expect(billing.billingDetails).toMatchObject({
        name: "Anna Schmidt",
        company: "Acme OÜ",
        taxIds: [
            { type: "eu_vat", value: "EE102030405", verification: "verified" },
        ],
        city: "Tallinn",
        country: "EE",
    });
});

const REFUNDED_PACK_BOUGHT_AT = Date.UTC(2026, 0, 15);
// How Stripe finds the checkout session of a refunded payment.
const REFUNDED_SESSION = {
    id: "cs_refunded",
    object: "checkout.session",
    mode: "payment",
    customer: "cus_refunded",
    url: null,
    status: "complete",
    payment_intent: "pi_refunded",
    amount_subtotal: 1000,
};

/** A paid p10 checkout from January, credited through the webhook, that Stripe can find by its payment. Auto top-up is on. */
async function buyRefundablePack(stripeState: MockStripeState) {
    const userId = await getSeededUserId();
    const balanceBefore = (await readRefundState(userId)).packBalance;
    const { event: purchase } = await completeCheckoutWithCard(stripeState, {
        id: "refunded",
        allowRedisplay: "always",
    });
    stripeState.checkoutSessions.push(REFUNDED_SESSION);
    await env.DB.batch([
        env.DB.prepare(
            "UPDATE stripe_checkout_credits SET created_at = ? WHERE user_id = ?",
        ).bind(REFUNDED_PACK_BOUGHT_AT, userId),
        env.DB.prepare(
            "UPDATE user SET auto_top_up_enabled = 1 WHERE id = ?",
        ).bind(userId),
    ]);
    return { userId, balanceBefore, purchase };
}

// The pack's $10 of credits cost $11 with the service fee.
const REFUNDED_CHARGE = {
    id: "ch_refunded",
    object: "charge",
    payment_intent: "pi_refunded",
    amount_captured: 1100,
    currency: "usd",
};

/** Gives the refund this state at Stripe and delivers its event. */
async function sendRefund(
    stripeState: MockStripeState,
    {
        id = "re_full",
        amount = 1100,
        status = "succeeded",
        type = "refund.created",
        charge = REFUNDED_CHARGE,
        previousAttributes,
        eventStatus = status,
    }: {
        id?: string;
        amount?: number;
        status?: string;
        /** Status in the event when it was sent before the current one. */
        eventStatus?: string;
        type?: string;
        charge?: Record<string, unknown>;
        previousAttributes?: Record<string, unknown>;
    } = {},
): Promise<number> {
    const refund = {
        id,
        object: "refund",
        amount,
        currency: "usd",
        status,
        charge,
        payment_intent: charge.payment_intent,
    };
    stripeState.refunds = [
        ...stripeState.refunds.filter((entry) => entry.id !== id),
        refund,
    ];
    const response = await postSignedStripeWebhook({
        id: `evt_${crypto.randomUUID()}`,
        type,
        livemode: false,
        data: {
            object: { ...refund, status: eventStatus },
            previous_attributes: previousAttributes,
        },
    });
    return response.status;
}

/** Gives the dispute this state at Stripe and delivers its event. */
async function sendDispute(
    stripeState: MockStripeState,
    type: "funds_withdrawn" | "funds_reinstated",
    status: string,
    amount = 1100,
): Promise<number> {
    const dispute = {
        id: "du_refunded",
        object: "dispute",
        amount,
        currency: "usd",
        status,
        charge: REFUNDED_CHARGE,
    };
    stripeState.fraudDisputes = [dispute];
    const response = await postSignedStripeWebhook({
        id: `evt_${crypto.randomUUID()}`,
        type: `charge.dispute.${type}`,
        livemode: false,
        data: { object: dispute },
    });
    return response.status;
}

async function setPaidBalance(userId: string, balance: number) {
    await env.DB.prepare("UPDATE user SET pack_balance = ? WHERE id = ?")
        .bind(balance, userId)
        .run();
}

async function readRefundState(userId: string) {
    const state = await env.DB.prepare(
        `SELECT COALESCE(pack_balance, 0) AS packBalance,
            COALESCE(tier_balance, 0) AS questBalance,
            auto_top_up_enabled AS autoTopUp,
            (SELECT COALESCE(SUM(pollen_credited), 0) FROM stripe_checkout_credits
             WHERE user_id = user.id) AS netCredited
        FROM user WHERE id = ?`,
    )
        .bind(userId)
        .first<{
            packBalance: number;
            questBalance: number;
            autoTopUp: number;
            netCredited: number;
        }>();
    if (!state) throw new Error("Expected seeded test user");
    return state;
}

test("a full refund takes the pack back once, and the next purchase asks for 3DS again", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore, purchase } = await buyRefundablePack(
        mocks.stripe.state,
    );
    const { questBalance } = await readRefundState(userId);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 10,
        autoTopUp: 1,
        netCredited: 10,
    });

    // Stripe delivers an event again when it gets no answer in time.
    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    // That holds for the purchase too: it must not give the pack back.
    expect((await postSignedStripeWebhook(purchase)).status).toBe(200);
    // Auto top-up goes off: the lower balance must not charge the card again.
    expect(await readRefundState(userId)).toEqual({
        packBalance: balanceBefore,
        questBalance,
        autoTopUp: 0,
        netCredited: 0,
    });
    // Quests count the credits since a launch date, so the reversal carries
    // its purchase's date and cancels it in the same window.
    const { results: creditTimes } = await env.DB.prepare(
        "SELECT DISTINCT created_at AS createdAt FROM stripe_checkout_credits WHERE user_id = ?",
    )
        .bind(userId)
        .all();
    expect(creditTimes).toEqual([{ createdAt: REFUNDED_PACK_BOUGHT_AT }]);

    mocks.stripe.state.requests.length = 0;
    await SELF.fetch(`${base}/checkout/p10`, {
        headers: { cookie: `better-auth.session_token=${sessionToken}` },
        redirect: "manual",
    });
    const body = mocks.stripe.state.requests.find(
        (request) => request.path === "/v1/checkout/sessions",
    )?.body;
    expect(body?.["payment_method_options[card][request_three_d_secure]"]).toBe(
        "any",
    );
});

test("a partial refund takes its share, and a later refund of the rest takes only the rest", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore } = await buyRefundablePack(
        mocks.stripe.state,
    );
    // Credits from elsewhere show that the refunds stop at their purchase.
    await setPaidBalance(userId, balanceBefore + 110);

    const first = { id: "re_first", amount: 275 };
    expect(await sendRefund(mocks.stripe.state, first)).toBe(200);
    expect(await sendRefund(mocks.stripe.state, first)).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 107.5,
        netCredited: 7.5,
    });

    const rest = { id: "re_rest", amount: 825 };
    expect(await sendRefund(mocks.stripe.state, rest)).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 100,
        netCredited: 0,
    });
});

test.for([
    ["part of the pack is spent", 4, 0, 6],
    ["the whole pack is spent", 0, 0, 10],
    ["the balance is overdrawn", -0.5, -0.5, 10],
] as const)(
    "a full refund takes only unspent credits when %s",
    async ([, balance, expected, netCredited], { sessionToken, mocks }) => {
        void sessionToken;
        await mocks.enable("stripe", "tinybird");
        const { userId } = await buyRefundablePack(mocks.stripe.state);
        await setPaidBalance(userId, balance);
        const { questBalance } = await readRefundState(userId);

        expect(await sendRefund(mocks.stripe.state)).toBe(200);
        const refunded = {
            packBalance: expected,
            questBalance,
            autoTopUp: 0,
            netCredited,
        };
        expect(await readRefundState(userId)).toEqual(refunded);

        // Credits bought later are not taken by a repeated event.
        await setPaidBalance(userId, 20);
        expect(await sendRefund(mocks.stripe.state)).toBe(200);
        expect(await readRefundState(userId)).toEqual({
            ...refunded,
            packBalance: 20,
        });
    },
);

test("a pending refund takes credits once it succeeds and gives them back if it fails", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore } = await buyRefundablePack(
        mocks.stripe.state,
    );
    const stripeState = mocks.stripe.state;
    const expectBalance = async (packBalance: number, netCredited: number) =>
        expect(await readRefundState(userId)).toMatchObject({
            packBalance,
            netCredited,
        });

    expect(await sendRefund(stripeState, { status: "pending" })).toBe(200);
    // An update that changes no status, such as a new receipt reference.
    const update = { type: "refund.updated" };
    expect(
        await sendRefund(stripeState, {
            ...update,
            previousAttributes: { destination_details: {} },
        }),
    ).toBe(200);
    await expectBalance(balanceBefore + 10, 10);

    expect(
        await sendRefund(stripeState, {
            ...update,
            previousAttributes: { status: "pending" },
        }),
    ).toBe(200);
    await expectBalance(balanceBefore, 0);

    const failure = { type: "refund.failed", status: "failed" };
    expect(await sendRefund(stripeState, failure)).toBe(200);
    expect(await sendRefund(stripeState, failure)).toBe(200);
    await expectBalance(balanceBefore + 10, 10);
});

test("a dispute takes the credits, and only winning it gives them back", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    const stripeState = mocks.stripe.state;
    // $3 are spent: the dispute takes 7, and winning it returns those 7.
    await setPaidBalance(userId, 7);
    const lost = { packBalance: 0, autoTopUp: 0, netCredited: 3 };
    for (const status of ["needs_response", "lost"]) {
        expect(await sendDispute(stripeState, "funds_withdrawn", status)).toBe(
            200,
        );
        expect(await readRefundState(userId)).toMatchObject(lost);
    }

    // A late repeat of the withdrawal must not take the credits again.
    for (const type of [
        "funds_reinstated",
        "funds_reinstated",
        "funds_withdrawn",
    ] as const) {
        expect(await sendDispute(stripeState, type, "won")).toBe(200);
        expect(await readRefundState(userId)).toMatchObject({
            packBalance: 7,
            netCredited: 10,
        });
    }
});

function addRefundedInvoicePayment(stripeState: MockStripeState) {
    stripeState.invoicePayments.push({
        id: "inpay_refunded",
        object: "invoice_payment",
        invoice: "in_refunded",
        amount_paid: 1100,
        amount_requested: 1100,
        currency: "usd",
        is_default: true,
        livemode: false,
        payment: { type: "payment_intent", payment_intent: "pi_refunded" },
        status: "paid",
    });
}

test("a refunded automatic top-up takes its credits and leaves checkout quests alone", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    await completeCheckoutWithCard(mocks.stripe.state, {
        id: "own_checkout",
        allowRedisplay: "always",
    });
    await insertAutoTopUpAttempt({
        userId,
        invoiceId: "in_refunded",
        status: "paid",
        completedAt: Date.now(),
    });
    addRefundedInvoicePayment(mocks.stripe.state);
    await setPaidBalance(userId, 15);

    expect(await sendRefund(mocks.stripe.state, { amount: 550 })).toBe(200);
    expect(await sendRefund(mocks.stripe.state, { amount: 550 })).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: 10,
        netCredited: 5,
    });

    const { progress } = await checkQuestsForUser(env, userId, [
        ACCOUNT_SETUP_QUEST_GROUP,
    ]);
    expect(progress).toContainEqual(
        expect.objectContaining({
            questId: "top_up_100_since_launch",
            current: 10,
        }),
    );
});

test("a refund of a payment that bought no credits changes nothing", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    const before = await readRefundState(userId);

    const charge = { ...REFUNDED_CHARGE, payment_intent: "pi_other" };
    expect(await sendRefund(mocks.stripe.state, { charge })).toBe(200);

    expect(await readRefundState(userId)).toEqual(before);
});

test("the parts of a full refund add up to the whole pack", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore } = await buyRefundablePack(
        mocks.stripe.state,
    );
    const charge = { ...REFUNDED_CHARGE, amount_captured: 1065 };
    for (const id of ["re_1", "re_2", "re_3"]) {
        expect(
            await sendRefund(mocks.stripe.state, { id, amount: 355, charge }),
        ).toBe(200);
    }
    const { packBalance, netCredited } = await readRefundState(userId);
    expect(packBalance).toBe(balanceBefore);
    expect(netCredited).toBeCloseTo(0, 8);
});

test("winning a dispute keeps the credits of a refund that stands", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore } = await buyRefundablePack(
        mocks.stripe.state,
    );
    const stripeState = mocks.stripe.state;
    const refund = { id: "re_part", amount: 275 };

    expect(await sendDispute(stripeState, "funds_withdrawn", "lost")).toBe(200);
    expect(await sendRefund(stripeState, refund)).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore,
        netCredited: 0,
    });

    for (let delivery = 0; delivery < 2; delivery++) {
        expect(await sendDispute(stripeState, "funds_reinstated", "won")).toBe(
            200,
        );
        expect(await sendRefund(stripeState, refund)).toBe(200);
        expect(await readRefundState(userId)).toMatchObject({
            packBalance: balanceBefore + 7.5,
            netCredited: 7.5,
        });
    }

    expect(
        await sendRefund(stripeState, {
            ...refund,
            type: "refund.failed",
            status: "failed",
        }),
    ).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 10,
        netCredited: 10,
    });
});

test("a failed refund gives nothing back while its replacement stands", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId, balanceBefore } = await buyRefundablePack(
        mocks.stripe.state,
    );
    const stripeState = mocks.stripe.state;
    const taken = { packBalance: balanceBefore, netCredited: 0 };
    const fail = (id: string) =>
        sendRefund(stripeState, {
            id,
            type: "refund.failed",
            status: "failed",
        });

    expect(await sendRefund(stripeState, { id: "re_a" })).toBe(200);
    expect(await sendRefund(stripeState, { id: "re_b" })).toBe(200);
    expect(await fail("re_a")).toBe(200);
    expect(await readRefundState(userId)).toMatchObject(taken);

    for (const id of ["re_b", "re_b", "re_a"]) {
        expect(await fail(id)).toBe(200);
        expect(await readRefundState(userId)).toMatchObject({
            packBalance: balanceBefore + 10,
            netCredited: 10,
        });
    }

    // A third one takes its own share, and old failures do not return it.
    expect(await sendRefund(stripeState, { id: "re_c", amount: 550 })).toBe(
        200,
    );
    expect(await fail("re_a")).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 5,
        netCredited: 5,
    });
});

test("what one refund found already spent is not kept from another one", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const stripeState = mocks.stripe.state;
    const { userId } = await buyRefundablePack(stripeState);
    const half = { amount: 550 };

    // The pack is spent when half of it is refunded. Later credit pays for
    // the other half, which is disputed and won.
    await setPaidBalance(userId, 0);
    expect(await sendRefund(stripeState, { ...half, id: "re_a" })).toBe(200);
    await setPaidBalance(userId, 10);
    expect(await sendDispute(stripeState, "funds_withdrawn", "lost", 550)).toBe(
        200,
    );
    expect((await readRefundState(userId)).packBalance).toBe(5);
    for (let delivery = 0; delivery < 2; delivery++) {
        expect(
            await sendDispute(stripeState, "funds_reinstated", "won", 550),
        ).toBe(200);
        expect((await readRefundState(userId)).packBalance).toBe(10);
    }
});

test("a failed refund gives back what it took when a later one found nothing left", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const stripeState = mocks.stripe.state;
    const { userId } = await buyRefundablePack(stripeState);
    const first = { id: "re_a", amount: 550 };

    await setPaidBalance(userId, 5);
    expect(await sendRefund(stripeState, first)).toBe(200);
    expect(await sendRefund(stripeState, { ...first, id: "re_b" })).toBe(200);
    await setPaidBalance(userId, 10);
    for (let delivery = 0; delivery < 2; delivery++) {
        expect(
            await sendRefund(stripeState, {
                ...first,
                status: "failed",
                type: "refund.failed",
            }),
        ).toBe(200);
        expect((await readRefundState(userId)).packBalance).toBe(15);
    }
});

test("a failed refund does not return what another one still claims", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const stripeState = mocks.stripe.state;
    const { userId, balanceBefore } = await buyRefundablePack(stripeState);
    const half = { id: "re_half", amount: 550 };

    // The dispute took everything, so the refund found nothing left to take.
    expect(
        await sendDispute(stripeState, "funds_withdrawn", "needs_response"),
    ).toBe(200);
    expect(await sendRefund(stripeState, half)).toBe(200);
    expect(await sendDispute(stripeState, "funds_reinstated", "won")).toBe(200);
    expect(
        await sendRefund(stripeState, {
            id: "re_other",
            amount: 110,
            status: "failed",
            type: "refund.failed",
        }),
    ).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 5,
        netCredited: 5,
    });

    expect(
        await sendRefund(stripeState, {
            ...half,
            status: "failed",
            type: "refund.failed",
        }),
    ).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 10,
        netCredited: 10,
    });
});

test("two failed refunds leave a standing dispute its share", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const stripeState = mocks.stripe.state;
    const { userId, balanceBefore } = await buyRefundablePack(stripeState);
    const refunds = ["re_a", "re_b"].map((id) => ({ id, amount: 440 }));

    for (const refund of refunds) {
        expect(await sendRefund(stripeState, refund)).toBe(200);
    }
    expect(
        await sendDispute(
            stripeState,
            "funds_withdrawn",
            "needs_response",
            660,
        ),
    ).toBe(200);
    for (const refund of refunds) {
        expect(
            await sendRefund(stripeState, {
                ...refund,
                status: "failed",
                type: "refund.failed",
            }),
        ).toBe(200);
    }
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: balanceBefore + 4,
        netCredited: 4,
    });
});

test("a new refund takes its share before the event of a failed one arrives", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const stripeState = mocks.stripe.state;
    const { userId, balanceBefore } = await buyRefundablePack(stripeState);
    const first = { id: "re_a", amount: 550 };
    const expectHalfTaken = async () =>
        expect(await readRefundState(userId)).toMatchObject({
            packBalance: balanceBefore + 5,
            netCredited: 5,
        });

    expect(await sendRefund(stripeState, first)).toBe(200);
    await expectHalfTaken();
    const failed = stripeState.refunds.find(({ id }) => id === "re_a");
    if (failed) failed.status = "failed";
    expect(await sendRefund(stripeState, { ...first, id: "re_b" })).toBe(200);
    await expectHalfTaken();
    expect(
        await sendRefund(stripeState, {
            ...first,
            status: "failed",
            type: "refund.failed",
        }),
    ).toBe(200);
    await expectHalfTaken();
});

test.for(["warning_needs_response", "warning_closed", "prevented"])(
    "a dispute with status %s takes nothing",
    async (status, { sessionToken, mocks }) => {
        void sessionToken;
        await mocks.enable("stripe", "tinybird");
        const { userId } = await buyRefundablePack(mocks.stripe.state);
        const before = await readRefundState(userId);
        expect(
            await sendDispute(mocks.stripe.state, "funds_withdrawn", status),
        ).toBe(200);
        expect(await readRefundState(userId)).toEqual(before);
    },
);

test("a refund that failed before its first event takes nothing", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    const before = await readRefundState(userId);
    for (const status of ["canceled", "failed"]) {
        expect(await sendRefund(mocks.stripe.state, { status })).toBe(200);
        expect(await readRefundState(userId)).toEqual(before);
    }
    // Its row stays, so the event of its success cannot take credits late.
    expect(
        await env.DB.prepare(
            "SELECT pollen_credited AS credits FROM stripe_checkout_credits WHERE session_id = 'reversal:cs_refunded:re_full'",
        ).first(),
    ).toEqual({ credits: 0 });
    expect(
        await sendRefund(mocks.stripe.state, {
            status: "failed",
            eventStatus: "succeeded",
        }),
    ).toBe(200);
    expect(await readRefundState(userId)).toEqual(before);
});

test("a refund leaves the paid credit that running requests set aside", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    await setPaidBalance(userId, 10);
    const hold = env.DB.prepare(
        "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, ?, ?, unixepoch() - ?)",
    );
    await env.DB.batch([
        hold.bind("hold_running", userId, "pack", 6, 0),
        hold.bind("hold_quest", userId, "tier", 1, 0),
        hold.bind("hold_expired", userId, "pack", 2, HOLD_TTL_SECONDS + 1),
    ]);

    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: 6,
        netCredited: 6,
    });
});

test("a refund in another currency is left for a person", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    const before = await readRefundState(userId);
    const charge = { ...REFUNDED_CHARGE, currency: "eur" };
    expect(await sendRefund(mocks.stripe.state, { charge })).toBe(200);
    expect(await readRefundState(userId)).toEqual(before);
});

// A failed attempt is credited when a later payment of its invoice succeeds.
test.for([
    ["pending", null, 500],
    ["failed", "card_declined", 500],
    ["failed", "verification mismatch: amount", 200],
] as const)(
    "a refund of a %s automatic top-up (%s) answers %i",
    async ([status, failureReason, expected], { sessionToken, mocks }) => {
        void sessionToken;
        await mocks.enable("stripe", "tinybird");
        const userId = await getSeededUserId();
        await insertAutoTopUpAttempt({
            userId,
            invoiceId: "in_refunded",
            status,
        });
        await env.DB.prepare(
            "UPDATE stripe_auto_top_up_attempt SET failure_reason = ? WHERE stripe_invoice_id = 'in_refunded'",
        )
            .bind(failureReason)
            .run();
        addRefundedInvoicePayment(mocks.stripe.state);
        const before = await readRefundState(userId);

        expect(await sendRefund(mocks.stripe.state)).toBe(expected);
        expect(await readRefundState(userId)).toEqual(before);
    },
);

// The top-up quests count the purchases since their launch. This pack is
// older, so its refund must not cancel a later purchase.
test("a refund of an older pack leaves a later purchase its top-up quest", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const { userId } = await buyRefundablePack(mocks.stripe.state);
    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    await completeCheckoutWithCard(mocks.stripe.state, {
        id: "after_refund",
        allowRedisplay: "always",
    });

    await checkQuestsForUser(env, userId, [ACCOUNT_SETUP_QUEST_GROUP]);

    const earned = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM rewards WHERE user_id = ? AND quest_id = 'top_up_since_launch'",
    )
        .bind(userId)
        .first<{ count: number }>();
    expect(earned?.count).toBe(1);
});

// Stripe does not order its events. Answering 200 to an early refund would
// lose it: the purchase is credited when its own event arrives.
test("a refund fails until its purchase is credited, then takes the pack back once", async ({
    sessionToken,
    mocks,
}) => {
    void sessionToken;
    await mocks.enable("stripe", "tinybird");
    const userId = await getSeededUserId();
    const before = await readRefundState(userId);
    mocks.stripe.state.checkoutSessions.push({
        ...REFUNDED_SESSION,
        metadata: { userId, packKey: "p10" },
    });

    expect(await sendRefund(mocks.stripe.state)).toBe(500);

    await completeCheckoutWithCard(mocks.stripe.state, {
        id: "refunded",
        allowRedisplay: "always",
    });
    // Stripe sends the event again until it is answered, and may repeat it.
    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    expect(await sendRefund(mocks.stripe.state)).toBe(200);
    expect(await readRefundState(userId)).toMatchObject({
        packBalance: before.packBalance,
        netCredited: 0,
    });
});

// Sent again only while the purchase can still be credited: these never are.
test.for<
    [
        string,
        (userId: string) => {
            metadata: Record<string, string>;
            amount_subtotal?: number;
        },
    ]
>([
    ["has no buyer", () => ({ metadata: { packKey: "p10" } })],
    [
        "has an unknown pack",
        (userId) => ({ metadata: { userId, packKey: "p_gone" } }),
    ],
    [
        "belongs to a deleted account",
        () => ({ metadata: { userId: "deleted-account", packKey: "p10" } }),
    ],
    [
        "paid nothing",
        (userId) => ({
            metadata: { userId, packKey: "p10" },
            amount_subtotal: 0,
        }),
    ],
])(
    "a refund is acknowledged when its uncredited checkout %s",
    async ([, session], { sessionToken, mocks }) => {
        void sessionToken;
        await mocks.enable("stripe", "tinybird");
        const userId = await getSeededUserId();
        const before = await readRefundState(userId);
        mocks.stripe.state.checkoutSessions.push({
            ...REFUNDED_SESSION,
            ...session(userId),
        });

        expect(await sendRefund(mocks.stripe.state)).toBe(200);

        expect(await readRefundState(userId)).toEqual(before);
    },
);
