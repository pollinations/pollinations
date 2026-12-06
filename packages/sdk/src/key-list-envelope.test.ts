import { afterEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

describe("account key list response envelope", () => {
    it.each([{}, { data: null }, { data: {} }, null])(
        "rejects a malformed response: %j",
        async (payload) => {
            vi.stubGlobal(
                "fetch",
                vi.fn().mockResolvedValue(Response.json(payload)),
            );
            const client = new Pollinations({ apiKey: "sk_test" });
            await expect(client.listKeys()).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it.each([[[]], [[{ id: "key_example", name: "Example" }]]])(
        "preserves a successful key list: %j",
        async (data) => {
            vi.stubGlobal(
                "fetch",
                vi.fn().mockResolvedValue(Response.json({ data })),
            );
            const client = new Pollinations({ apiKey: "sk_test" });
            await expect(client.listKeys()).resolves.toEqual(data);
        },
    );
});
