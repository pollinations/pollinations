import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

function newClient() {
    return new Pollinations({ apiKey: "sk_test" });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("buffered chat completion choices validation", () => {
    it.each([
        { kind: "missing", payload: {} },
        { kind: "null", payload: { choices: null } },
        { kind: "object", payload: { choices: {} } },
        { kind: "null row", payload: { choices: [null] } },
        { kind: "string row", payload: { choices: ["unexpected"] } },
        { kind: "array row", payload: { choices: [["unexpected"]] } },
    ])(
        "rejects malformed chat completion choices ($kind)",
        async ({ payload }) => {
            fetchMock.mockImplementation(() => Response.json(payload));
            const client = newClient();
            await expect(
                client.chat([{ role: "user", content: "Write a report" }]),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
            await expect(client.text("Write a report")).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("keeps valid chat completions and empty choices arrays", async () => {
        const completion = {
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                },
            ],
        };
        fetchMock.mockResolvedValueOnce(Response.json(completion));
        await expect(
            newClient().chat([{ role: "user", content: "hello" }]),
        ).resolves.toEqual(completion);

        fetchMock.mockResolvedValueOnce(Response.json({ choices: [] }));
        await expect(
            newClient().chat([{ role: "user", content: "hello" }]),
        ).resolves.toEqual({ choices: [] });
    });
});
