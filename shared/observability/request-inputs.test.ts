import { Hono } from "hono";
import type { RequestIdVariables } from "hono/request-id";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ErrorVariables, handleError } from "../error.ts";
import { collectRequestInputs } from "./request-inputs.ts";

const REDACTED = "[redacted]";
const BIG_BYTES = 1024 * 1024;
const FILLER = "A".repeat(BIG_BYTES);

afterEach(() => {
    vi.unstubAllGlobals();
});

function appWithCollectRoute() {
    const app = new Hono();
    app.post("/collect", async (c) => {
        const inputs = await collectRequestInputs(c);
        return c.json(inputs);
    });
    return app;
}

function jsonRequest(body: string, method = "POST") {
    return new Request("https://worker.test/collect", {
        method,
        headers: { "content-type": "application/json" },
        body,
    });
}

describe("collectRequestInputs bounds the request body", () => {
    it("returns a truncate marker instead of an oversized JSON body", async () => {
        const app = appWithCollectRoute();
        const body = `{"api_key":"sk_body_secret","filler":"${FILLER}"}`;
        const response = await app.request(jsonRequest(body));
        const inputs = (await response.json()) as Record<string, unknown>;
        expect(inputs.body).toMatchObject({
            error: "request_body_truncated",
        });
        const truncated = inputs.body as { bytes?: number; limit?: number };
        expect(truncated.bytes).toBeGreaterThanOrEqual(body.length);
        expect(truncated.limit).toBeLessThan(BIG_BYTES / 10);
        expect(JSON.stringify(inputs)).not.toContain("sk_body_secret");
        expect(JSON.stringify(inputs)).not.toContain(FILLER.slice(0, 64));
    });

    it("keeps parsing and redacting small JSON bodies", async () => {
        const app = appWithCollectRoute();
        const response = await app.request(
            jsonRequest(`{"api_key":"sk_body_secret","prompt":"hello"}`),
        );
        const inputs = (await response.json()) as {
            body: Record<string, unknown>;
        };
        expect(inputs.body).toEqual({
            api_key: REDACTED,
            prompt: "hello",
        });
    });

    it("truncates non-JSON text bodies too", async () => {
        const app = new Hono();
        app.post("/collect", async (c) => {
            const inputs = await collectRequestInputs(c);
            return c.json(inputs);
        });
        const response = await app.request(
            new Request("https://worker.test/collect", {
                method: "POST",
                headers: { "content-type": "text/plain" },
                body: FILLER,
            }),
        );
        const inputs = (await response.json()) as Record<string, unknown>;
        expect(inputs.body).toMatchObject({ error: "request_body_truncated" });
        expect(JSON.stringify(inputs)).not.toContain(FILLER.slice(0, 64));
    });

    it("cancels the unread tail of an oversized stream", async () => {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(FILLER));
            },
            cancel() {
                cancelled = true;
            },
        });
        const app = appWithCollectRoute();
        const response = await app.request(
            new Request("https://worker.test/collect", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: stream,
                // @ts-expect-error -- Node's Request duplex option
                duplex: "half",
            }),
        );
        await response.json();
        expect(cancelled).toBe(true);
    });
});

describe("handleError keeps the error envelope bounded", () => {
    it("ships a truncated request_inputs to Tinybird instead of the whole body", async () => {
        const ingested: { url: string; body: string }[] = [];
        const fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
            ingested.push({ url, body: String(init.body) });
            return new Response("{}", { status: 200 });
        });
        vi.stubGlobal("fetch", fetchSpy);

        const app = new Hono<{
            Bindings: {
                ENVIRONMENT: string;
                TINYBIRD_INGEST_URL: string;
                TINYBIRD_INGEST_TOKEN: string;
            };
            Variables: RequestIdVariables & ErrorVariables;
        }>();
        app.onError((err, c) => handleError(err, c));
        // Mirrors an auth/D1 middleware failing before any route handler (or
        // bodyLimit) gets to run — the exact ordering the error path exposes.
        app.post("/v1/boom", () => {
            throw new Error("simulated D1 failure before the body was read");
        });

        const pending: Promise<unknown>[] = [];
        const ctx = {
            waitUntil: (promise: Promise<unknown>) => {
                pending.push(promise);
                return Promise.resolve();
            },
        };
        const response = await app.fetch(
            new Request("https://worker.test/v1/boom", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: `{"api_key":"sk_body_secret","filler":"${FILLER}"}`,
            }),
            {
                ENVIRONMENT: "test",
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=error_event",
                TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
            },
            ctx as unknown as Parameters<typeof app.fetch>[2],
        );
        expect(response.status).toBe(500);
        await Promise.all(pending);

        expect(ingested).toHaveLength(1);
        expect(ingested[0].url).toBe(
            "https://tinybird.test/v0/events?name=error_event",
        );
        // The whole ingest event stays small even when the request body was 1 MiB.
        expect(ingested[0].body.length).toBeLessThan(100_000);
        const event = JSON.parse(ingested[0].body) as Record<string, unknown>;
        const requestInputs = JSON.parse(event.request_inputs as string) as {
            body?: Record<string, unknown>;
        };
        expect(requestInputs.body).toMatchObject({
            error: "request_body_truncated",
        });
        expect(ingested[0].body).not.toContain("sk_body_secret");
        expect(ingested[0].body).not.toContain(FILLER.slice(0, 64));
    });
});
