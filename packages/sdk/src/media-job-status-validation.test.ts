import { afterEach, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

const id = "a".repeat(64);

afterEach(() => vi.unstubAllGlobals());

it.each([
    ["empty object", {}],
    ["unknown status", { id, status: "queued", created_at: 1 }],
    ["mismatched id", { id: "b".repeat(64), status: "pending", created_at: 1 }],
    ["missing id", { status: "pending", created_at: 1 }],
    ["missing created_at", { id, status: "pending" }],
    ["null body", null],
    ["array body", []],
])("job() rejects malformed HTTP 200 status: %s", async (_name, payload) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));
    const client = new Pollinations({ apiKey: "sk_test" });
    await expect(client.job(id)).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        status: 502,
    });
});

it("job() rejects a non-JSON HTTP 200 body with a typed error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not json")));
    const client = new Pollinations({ apiKey: "sk_test" });
    await expect(client.job(id)).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        status: 502,
    });
});

it.each(["pending", "succeeded", "failed"] as const)(
    "job() accepts a valid %s status",
    async (status) => {
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    Response.json({ id, status, created_at: 1 }),
                ),
        );
        const client = new Pollinations({ apiKey: "sk_test" });
        await expect(client.job(id)).resolves.toMatchObject({
            id,
            status,
            created_at: 1,
        });
    },
);
