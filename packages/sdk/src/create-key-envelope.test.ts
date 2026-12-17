import { afterEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

describe("create key response envelope", () => {
    it.each([null, [], "text", 42])(
        "rejects a non-object response: %j",
        async (payload) => {
            vi.stubGlobal(
                "fetch",
                vi.fn().mockResolvedValue(Response.json(payload)),
            );
            const client = new Pollinations({ apiKey: "sk_test" });
            await expect(
                client.createKey({ name: "example" }),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("preserves a successful creation response", async () => {
        const created = {
            id: "key_example",
            key: "sk_example",
            name: "example",
        };
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(Response.json(created)),
        );
        const client = new Pollinations({ apiKey: "sk_test" });
        await expect(client.createKey({ name: "example" })).resolves.toEqual(
            created,
        );
    });

    it("forwards the optional key description", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(Response.json({ id: "key_example" }));
        vi.stubGlobal("fetch", fetchMock);
        const client = new Pollinations({ apiKey: "sk_test" });
        await client.createKey({
            name: "example",
            description: "nightly bot key",
        });

        const init = fetchMock.mock.calls[0][1] as RequestInit;
        expect(JSON.parse(init.body as string)).toMatchObject({
            name: "example",
            description: "nightly bot key",
        });
    });
});
