import { describe, expect, it } from "vitest";
import {
    MAX_STRIPE_TINYBIRD_ERROR_BYTES,
    MAX_STRIPE_WEBHOOK_BODY_BYTES,
    readBoundedStripeTinybirdError,
    stripeWebhooksRoutes,
} from "../src/routes/stripe-webhooks.ts";

describe("stripe-webhooks hardening", () => {
    it("rejects oversized webhook payloads with 413 before buffering the full body", async () => {
        const oversized = "x".repeat(MAX_STRIPE_WEBHOOK_BODY_BYTES + 1024);
        const res = await stripeWebhooksRoutes.request(
            "/stripe",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "stripe-signature": "t=1,v1=deadbeef",
                },
                body: oversized,
            },
            {
                STRIPE_SECRET_KEY: "sk_test_123",
                STRIPE_WEBHOOK_SECRET: "whsec_test_123",
            } as never,
        );
        expect(res.status).toBe(413);
    });

    it("rejects missing stripe-signature with 400 before reading the body", async () => {
        const res = await stripeWebhooksRoutes.request(
            "/stripe",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id: "evt_1" }),
            },
            {
                STRIPE_SECRET_KEY: "sk_test_123",
                STRIPE_WEBHOOK_SECRET: "whsec_test_123",
            } as never,
        );
        expect(res.status).toBe(400);
    });

    it("caps oversized/infinite Tinybird error streams at 16 KiB and cancels the stream", async () => {
        let cancelled = false;
        let chunks = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                chunks += 1;
                controller.enqueue(new Uint8Array(4096).fill(0x65));
            },
            cancel() {
                cancelled = true;
            },
        });
        const response = new Response(stream, { status: 500 });

        const text = await readBoundedStripeTinybirdError(
            response,
            MAX_STRIPE_TINYBIRD_ERROR_BYTES,
        );
        expect(text.length).toBe(MAX_STRIPE_TINYBIRD_ERROR_BYTES);
        expect(cancelled).toBe(true);
        expect(chunks).toBeLessThanOrEqual(5);
    });
});
