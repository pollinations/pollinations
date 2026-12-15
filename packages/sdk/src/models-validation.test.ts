import { afterEach, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

function newClient() {
    return new Pollinations({
        apiKey: "sk_test",
        baseUrl: "https://example.test",
    });
}

it.each([
    ["an object", { message: "temporarily unavailable" }],
    ["a string", "unavailable"],
])(
    "models rejects a non-array response body (%s) with INVALID_RESPONSE",
    async (_name, body) => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

        await expect(newClient().models()).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
            status: 502,
        });
    },
);

it("models accepts a valid empty list", async () => {
    const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetchMock);

    const client = newClient();
    await expect(client.models()).resolves.toEqual([]);
    await expect(client.models("text")).resolves.toEqual([]);
});
