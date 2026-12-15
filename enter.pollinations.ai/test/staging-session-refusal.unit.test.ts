import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetSessionToken, genFetch } from "../frontend/src/api.ts";

vi.mock("../frontend/src/config.ts", () => ({
    config: {
        apiBaseUrl: "https://enter.example/api",
        genBaseUrl: "https://gen.example",
    },
}));

const redirect = "/error?error=staging_is_invite-only";
const refusal = {
    success: false,
    error: { message: "staging is invite-only", code: "FORBIDDEN" },
    status: 403,
};

describe("Dashboard staging session refusal", () => {
    const replace = vi.fn();

    beforeEach(() => {
        replace.mockClear();
        vi.stubGlobal("location", { pathname: "/keys", replace });
    });

    afterEach(() => {
        forgetSessionToken();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function mockSession(response: Response) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === "/api/session-token") return response;
                return Response.json(
                    {
                        authorization: new Headers(init?.headers).get(
                            "Authorization",
                        ),
                    },
                    { status: 200 },
                );
            });
    }

    it("opens the existing staging refusal page without issuing a token", async () => {
        mockSession(Response.json(refusal, { status: 403 }));
        const result = await genFetch("/account/profile");
        expect(await result.json()).toEqual({ authorization: null });
        expect(replace).toHaveBeenCalledExactlyOnceWith(redirect);
    });

    it.each([
        [401, refusal],
        [403, { error: { message: "Permission denied" } }],
        [403, { error: { message: "Account suspended" } }],
    ])(
        "does not redirect for unrelated response %i %j",
        async (status, body) => {
            mockSession(Response.json(body, { status }));
            const result = await genFetch("/account/profile");
            expect(await result.json()).toEqual({ authorization: null });
            expect(replace).not.toHaveBeenCalled();
        },
    );

    it("does not redirect for a non-JSON 403", async () => {
        mockSession(new Response("Forbidden", { status: 403 }));
        await genFetch("/account/profile");
        expect(replace).not.toHaveBeenCalled();
    });

    it("does not redirect from the error page itself", async () => {
        vi.stubGlobal("location", { pathname: "/error", replace });
        mockSession(Response.json(refusal, { status: 403 }));
        await genFetch("/account/profile");
        expect(replace).not.toHaveBeenCalled();
    });

    it("keeps a valid session token and does not redirect", async () => {
        mockSession(Response.json({ token: "session-test", expiresIn: 3600 }));
        const result = await genFetch("/account/profile");
        expect(await result.json()).toEqual({
            authorization: "Bearer session-test",
        });
        expect(replace).not.toHaveBeenCalled();
    });
});
