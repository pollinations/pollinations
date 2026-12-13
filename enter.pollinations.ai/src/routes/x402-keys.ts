import { isUserBanned } from "@shared/auth/ban.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { POLLEN_PACKS } from "@shared/pollen-packs.ts";
import { weftPaymentMiddlewareHono } from "@weftlabs/sdk/facilitator/middleware";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute } from "hono-openapi";
import type { Env } from "../env.ts";
import {
    abortUnsettledPurchase,
    creditPurchase,
    getPurchase,
    legacyPaymentId,
    PAYMENT_USED,
    paymentId,
    preparePurchase,
    purchaseAmountUsd,
} from "../services/x402-key-purchases.ts";

function paymentSignature(c: {
    req: { header: (name: string) => string | undefined };
}): string | undefined {
    return c.req.header("payment-signature") ?? c.req.header("x-payment");
}

const X402_DOCS_URL = "https://gen.pollinations.ai/docs/llm.txt?section=x402";

// x402 Bazaar discovery metadata, in the shape @x402/extensions
// declareDiscoveryExtension builds for a GET without query parameters, so
// x402 indexes can describe what a buyer gets for the payment.
const BAZAAR_DISCOVERY = {
    bazaar: {
        info: {
            input: { type: "http", method: "GET" },
            output: {
                type: "json",
                example: { id: "key_id", key: "sk_...", pollen: 0.5 },
            },
        },
        schema: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            properties: {
                input: {
                    type: "object",
                    properties: {
                        type: { type: "string", const: "http" },
                        method: {
                            type: "string",
                            enum: ["GET", "HEAD", "DELETE"],
                        },
                    },
                    required: ["type", "method"],
                    additionalProperties: false,
                },
                output: {
                    type: "object",
                    properties: {
                        type: { type: "string" },
                        example: { type: "object" },
                    },
                    required: ["type"],
                },
            },
            required: ["input"],
        },
    },
};

export const x402KeysRoutes = new Hono<Env>()
    .get(
        "/",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Choose an x402 prepaid API key amount",
            description:
                "Buy a new secret API key without a Pollinations login. GET or POST to /api/x402/keys/0.50 for a $0.50 key, or use one of the existing pack URLs below. Choose any amount from $0.01 to $10,000 in cents.",
            // OpenAPI requires at least one response code per operation.
            responses: {
                200: {
                    description:
                        "The URL template for any amount, and the fixed packs",
                },
            },
        }),
        (c) => {
            c.header("Cache-Control", "public, max-age=300");
            return c.json({
                docs: X402_DOCS_URL,
                amountUrl: `${new URL("/api/x402/keys/", c.req.url)}{amountUsd}`,
                packs: POLLEN_PACKS.map((pack) => ({
                    packKey: pack.packKey,
                    priceUsd: pack.amountUsd,
                    pollen: pack.amountUsd,
                    url: new URL(
                        `/api/x402/keys/${pack.packKey}`,
                        c.req.url,
                    ).toString(),
                    method: "POST",
                })),
            });
        },
    )
    .on(
        ["GET", "POST"],
        "/:packKey",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Buy a prepaid API key with x402",
            description:
                "GET or POST to /api/x402/keys/{amountUsd} to pay that amount in USDC and receive a new secret API key with that budget. Existing pack keys also work. Returns 402 with exact payment terms; retry with PAYMENT-SIGNATURE. Each payment returns its key once; any later request with it gets 409.",
            responses: {
                200: { description: "Prepaid API key" },
                400: { description: "Invalid x402 payment signature" },
                402: { description: "x402 payment required" },
                404: { description: "Invalid prepaid amount or pack" },
                409: { description: "x402 payment already used" },
                503: { description: "Purchases are not configured" },
            },
        }),
        async (c) => {
            c.header("Cache-Control", "private, no-store");
            const purchaseKey = c.req.param("packKey");
            const amountUsd = purchaseAmountUsd(purchaseKey);
            if (!amountUsd)
                throw new HTTPException(404, {
                    message: "Invalid prepaid amount or pack",
                });

            const { WEFT_SELLER_API_KEY, WEFT_PAY_TO, WEFT_NETWORK } = c.env;
            const holdingUserId = c.env.X402_HOLDING_USER_ID;
            if (
                !WEFT_SELLER_API_KEY ||
                !WEFT_PAY_TO ||
                !WEFT_NETWORK ||
                !holdingUserId ||
                !c.env.WEFT_FACILITATOR_URL
            ) {
                throw new HTTPException(503, {
                    message: "x402 prepaid keys are not configured",
                });
            }
            const [holdingUser] = await drizzle(c.env.DB)
                .select()
                .from(userTable)
                .where(eq(userTable.id, holdingUserId))
                .limit(1);
            if (!holdingUser || isUserBanned(holdingUser)) {
                throw new HTTPException(503, {
                    message: "x402 prepaid keys are unavailable",
                });
            }

            const signature = paymentSignature(c);
            let id: string | undefined;
            if (signature) {
                try {
                    id = await paymentId(signature);
                } catch {
                    throw new HTTPException(400, {
                        message: "Invalid x402 payment signature",
                    });
                }
                // Settlement publishes the signed payment, so anyone can
                // rebuild this header: never return a stored key or resume.
                if (
                    (await getPurchase(c.env.DB, id)) ||
                    (await getPurchase(
                        c.env.DB,
                        await legacyPaymentId(signature),
                    ))
                )
                    throw new HTTPException(409, { message: PAYMENT_USED });
            }

            let issued: { id: string; key: string } | undefined;
            const paymentRoute = {
                accepts: [
                    {
                        scheme: "exact",
                        network: WEFT_NETWORK as `${string}:${string}`,
                        payTo: WEFT_PAY_TO,
                        price: `$${amountUsd}`,
                    },
                ],
                description: `Pollinations API key with $${amountUsd} prepaid. Send it as a Bearer token to gen.pollinations.ai for image, text, audio and video generation.`,
                mimeType: "application/json",
            };
            const payment = (
                weftPaymentMiddlewareHono as unknown as (
                    routes: Parameters<typeof weftPaymentMiddlewareHono>[0],
                    config: Parameters<typeof weftPaymentMiddlewareHono>[1],
                ) => MiddlewareHandler<Env>
            )(
                {
                    "GET *": { ...paymentRoute, extensions: BAZAAR_DISCOVERY },
                    "POST *": paymentRoute,
                },
                {
                    apiKey: WEFT_SELLER_API_KEY,
                    facilitator: { url: c.env.WEFT_FACILITATOR_URL },
                    name: "Pollinations Prepaid API Key",
                    type: "api",
                    tags: ["ai", "credits"],
                    schemes: [
                        {
                            network: WEFT_NETWORK as `${string}:${string}`,
                            server: new ExactEvmScheme(),
                        },
                    ],
                },
            );
            const response = await payment(c, async () => {
                if (!id)
                    throw new Error("Verified x402 payment has no signature");
                issued = await preparePurchase(
                    c.env,
                    c.executionCtx,
                    id,
                    holdingUserId,
                    purchaseKey,
                );
                c.res = c.json({
                    id: issued.id,
                    key: issued.key,
                    pollen: amountUsd,
                });
            });
            if (response) c.res = response;
            if (
                issued &&
                (!c.res.ok || !c.res.headers.has("payment-response"))
            ) {
                await abortUnsettledPurchase(c.env.DB, id as string, issued.id);
            }
            if (!issued || !c.res.ok) return c.res;
            if (!c.res.headers.has("payment-response")) {
                throw new Error("x402 settlement receipt missing");
            }
            try {
                await creditPurchase(
                    c.env.DB,
                    id as string,
                    holdingUserId,
                    issued.id,
                );
            } catch (error) {
                c.get("log").error("x402 key credit failed: {error}", {
                    error,
                });
                // The paid handler already set c.res, so a returned response
                // would be ignored and the unfunded key sent with a 200.
                c.res = c.json(
                    {
                        error: "Payment settled but key activation failed. Contact billing@pollinations.ai with the transaction hash.",
                    },
                    503,
                );
                return c.res;
            }
            return c.res;
        },
    );
