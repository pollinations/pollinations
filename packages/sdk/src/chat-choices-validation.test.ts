import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

// Build a minimal Response-like object good enough for the client paths.
function makeResponse(body: unknown): Response {
    const resp: Record<string, unknown> = {
        ok: true,
        status: 200,
        headers: {
            get: () => null,
        },
        json: async () => body,
        text: async () => JSON.stringify(body),
        arrayBuffer: async () => new ArrayBuffer(8),
    };
    return resp as unknown as Response;
}

function newClient() {
    return new Pollinations({
        apiKey: "sk_test",
        baseUrl: "https://example.test",
    });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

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
            fetchMock.mockResolvedValue(makeResponse(payload));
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
        fetchMock.mockResolvedValueOnce(makeResponse(completion));
        await expect(
            newClient().chat([{ role: "user", content: "hello" }]),
        ).resolves.toEqual(completion);

        fetchMock.mockResolvedValueOnce(makeResponse({ choices: [] }));
        await expect(
            newClient().chat([{ role: "user", content: "hello" }]),
        ).resolves.toEqual({ choices: [] });
    });
});
