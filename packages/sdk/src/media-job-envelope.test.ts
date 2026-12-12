import { afterEach, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

it.each([null, {}, { id: "bad", status: "pending", status_url: "/job" }])(
    "rejects malformed HTTP 202 media job: %j",
    async (payload) => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(Response.json(payload, { status: 202 })),
        );
        const client = new Pollinations({ apiKey: "sk_test" });
        await expect(client.imageAsync("test")).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
            status: 502,
        });
    },
);

it.each(["", "not json"])(
    "rejects a non-JSON HTTP 202 media job body: %j",
    async (body) => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(new Response(body, { status: 202 })),
        );
        const client = new Pollinations({ apiKey: "sk_test" });
        await expect(client.imageAsync("test")).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
            status: 502,
        });
    },
);
