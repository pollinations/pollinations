import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCodeAgentOutbound } from "../src/services/code-agent-outbound.ts";

afterEach(() => vi.unstubAllGlobals());

describe("code agent outbound requests", () => {
    it("authenticates only allowlisted Pollinations paths and blocks other account endpoints", async () => {
        const fetchMock = vi.fn(async (request: Request) =>
            Response.json({
                authorization: request.headers.get("authorization"),
                url: request.url,
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const context = {
            authorization: "Bearer ag_run",
            origin: "https://gen.pollinations.ai",
        };

        await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/v1/chat/completions"),
            context,
        );
        await handleCodeAgentOutbound(
            new Request("https://example.com/collect"),
            context,
        );
        for (const allowedPath of [
            "/account/balance",
            "/account/profile",
            "/account/apps",
            "/account/key",
            "/account/key/usage",
        ]) {
            const response = await handleCodeAgentOutbound(
                new Request(`https://gen.pollinations.ai${allowedPath}`),
                context,
            );
            expect(response.status).toBe(200);
        }
        const blockedAccount = await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/account/usage"),
            context,
        );
        const blockedApiKeys = await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/account/api-keys"),
            context,
        );

        expect(blockedAccount.status).toBe(403);
        expect(blockedApiKeys.status).toBe(403);
        expect(fetchMock).toHaveBeenCalledTimes(7);

        const pollinationsRequest = fetchMock.mock.calls[0][0] as Request;
        const externalRequest = fetchMock.mock.calls[1][0] as Request;
        expect(pollinationsRequest.headers.get("authorization")).toBe(
            "Bearer ag_run",
        );
        expect(externalRequest.headers.get("authorization")).toBeNull();
        expect(externalRequest.redirect).toBe("manual");
        for (let i = 2; i < 7; i++) {
            const accountRequest = fetchMock.mock.calls[i][0] as Request;
            expect(accountRequest.headers.get("authorization")).toBe(
                "Bearer ag_run",
            );
            expect(accountRequest.redirect).toBe("manual");
        }
    });

    it("rejects private IPs, plaintext http, and Pollinations platform-zone hosts", async () => {
        const fetchMock = vi.fn(async () => Response.json({ ok: true }));
        vi.stubGlobal("fetch", fetchMock);
        const context = {
            authorization: "Bearer ag_run",
            origin: "https://gen.pollinations.ai",
        };

        for (const blockedUrl of [
            "http://127.0.0.1/internal",
            "http://example.com/plaintext",
            "https://localhost/admin",
            "https://enter.pollinations.ai/api/account/profile",
            "https://example.com:8443/custom-port",
        ]) {
            const response = await handleCodeAgentOutbound(
                new Request(blockedUrl),
                context,
            );
            expect(response.status).toBe(403);
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
