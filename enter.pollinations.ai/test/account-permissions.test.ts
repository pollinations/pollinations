import {
    hasAccountPermission,
    requireAccountPermission,
} from "@shared/auth/account-permissions.ts";
import type { RefusalContext } from "@shared/http/fix-link.ts";
import { PermissionRequiredError } from "@shared/http/permission-required-error.ts";
import { describe, expect, it } from "vitest";

function makeContext(
    permissions?: string[],
    opts?: { agentRun?: boolean },
): RefusalContext {
    return {
        req: { url: "https://enter.pollinations.ai/api/account/agents" },
        env: { BETTER_AUTH_SECRET: "test-secret" },
        var: {
            auth: {
                apiKey: {
                    id: "key_123",
                    permissions: permissions
                        ? { account: permissions }
                        : undefined,
                },
                ...(opts?.agentRun && {
                    agentRun: { agentModelId: "community/alice/bot" },
                }),
            },
        },
    } as unknown as RefusalContext;
}

describe("requireAccountPermission", () => {
    it("allows a key with the primary agents permission", () => {
        expect(() =>
            requireAccountPermission(makeContext(["agents"]), "agents", [
                "keys",
            ]),
        ).not.toThrow();
    });

    it("allows a key with an alternate keys permission", () => {
        expect(() =>
            requireAccountPermission(makeContext(["keys"]), "agents", ["keys"]),
        ).not.toThrow();
    });

    it("does not let an agents-only key pass a keys check", () => {
        expect(
            hasAccountPermission(
                { permissions: { account: ["agents"] } },
                "keys",
            ),
        ).toBe(false);
        expect(() =>
            requireAccountPermission(makeContext(["agents"]), "keys"),
        ).toThrow(PermissionRequiredError);
    });

    it("refuses a key lacking both agents and keys with a grant link for agents", () => {
        let caught: unknown;
        try {
            requireAccountPermission(makeContext(["usage"]), "agents", [
                "keys",
            ]);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(PermissionRequiredError);
        const err = caught as PermissionRequiredError;
        expect(err.status).toBe(403);
        expect(err.message).toContain(
            "API key does not have 'account:agents' permission.",
        );
        expect(err.fixUrl).toContain("permission=agents");
        expect(err.fixUrl).toContain("id=key_123");
    });

    it("refuses agent run tokens without returning a grant link", () => {
        expect(() =>
            requireAccountPermission(
                makeContext([], { agentRun: true }),
                "agents",
                ["keys"],
            ),
        ).toThrow("Agent runs can't use 'account:agents'.");
    });
});
