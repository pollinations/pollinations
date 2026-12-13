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

const id = "a".repeat(64);

it.each([
    {},
    { id, status: "running", created_at: 10 },
    { id, status: "pending" },
    { id: "b".repeat(64), status: "pending", created_at: 10 },
    "busy",
])("rejects a malformed HTTP 200 media job status: %j", async (payload) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));
    const client = new Pollinations({ apiKey: "sk_test" });
    await expect(client.job(id)).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        status: 502,
    });
});

it("rejects a non-JSON HTTP 200 job status with a typed error", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("<html>upstream error</html>")),
    );
    const client = new Pollinations({ apiKey: "sk_test" });
    await expect(client.job(id)).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        status: 502,
    });
});

it.each(["pending", "succeeded", "failed"])(
    "returns a well-formed %s job status unchanged",
    async (status) => {
        const payload = { id, status, created_at: 10 };
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(Response.json(payload)),
        );
        const client = new Pollinations({ apiKey: "sk_test" });
        await expect(client.job(id)).resolves.toEqual(payload);
    },
);
