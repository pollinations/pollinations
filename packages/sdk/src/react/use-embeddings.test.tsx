import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthContextValue } from "./contexts.js";
import { AuthContext } from "./contexts.js";
import { useEmbeddings } from "./use-embeddings.js";

function jsonResponse(body: unknown): Response {
    return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        json: async () => body,
    } as Response;
}

function authValue(
    overrides: Partial<AuthContextValue> = {},
): AuthContextValue {
    return {
        apiKey: "sk_test",
        isLoggedIn: true,
        isHydrated: true,
        error: null,
        login: vi.fn(),
        logout: vi.fn(),
        setApiKey: vi.fn(),
        enterUrl: "https://enter.example",
        apiBaseUrl: "https://enter.example/api",
        ...overrides,
    };
}

describe("useEmbeddings", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("runs a request with the provider key and exposes the result", async () => {
        const response = {
            object: "list",
            data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
            model: "text-embedding-3-small",
            usage: { prompt_tokens: 2, total_tokens: 2 },
        };
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(jsonResponse(response));
        let latest: ReturnType<typeof useEmbeddings> | null = null;
        function Probe() {
            latest = useEmbeddings();
            return null;
        }
        await act(async () => {
            create(
                <AuthContext.Provider value={authValue()}>
                    <Probe />
                </AuthContext.Provider>,
            );
        });
        await act(async () => {
            await (latest as unknown as ReturnType<typeof useEmbeddings>).run(
                "hello",
            );
        });
        expect(
            (latest as unknown as ReturnType<typeof useEmbeddings>).data,
        ).toEqual(response);
        expect(fetchMock).toHaveBeenCalledWith(
            "https://gen.pollinations.ai/v1/embeddings",
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: "Bearer sk_test",
                }),
            }),
        );
    });
});
