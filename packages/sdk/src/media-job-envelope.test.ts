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
