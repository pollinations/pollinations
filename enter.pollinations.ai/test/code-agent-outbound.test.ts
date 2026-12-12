import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCodeAgentOutbound } from "../src/services/code-agent-outbound.ts";

afterEach(() => vi.unstubAllGlobals());

describe("code agent outbound requests", () => {
    it("authenticates only allowlisted Pollinations paths and blocks account endpoints", async () => {
        const fetchMock = vi.fn(async (request: Request) =>
            Response.json({
                authorization: request.headers.get("authorization"),
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const context = {
            authorization: "Bearer ag_run",
            origin: "https://gen.pollinations.ai",
        };

        await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/v1/responses"),
            context,
        );
        await handleCodeAgentOutbound(
            new Request("https://example.com/collect"),
            context,
        );
        const blockedAccount = await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/account/key"),
            context,
        );
        const blockedProfile = await handleCodeAgentOutbound(
            new Request("https://gen.pollinations.ai/account/profile"),
            context,
        );

        expect(blockedAccount.status).toBe(403);
        expect(blockedProfile.status).toBe(403);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        const pollinationsRequest = fetchMock.mock.calls[0][0] as Request;
        const externalRequest = fetchMock.mock.calls[1][0] as Request;
        expect(pollinationsRequest.headers.get("authorization")).toBe(
            "Bearer ag_run",
        );
        expect(externalRequest.headers.get("authorization")).toBeNull();
        expect(externalRequest.redirect).toBe("manual");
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
