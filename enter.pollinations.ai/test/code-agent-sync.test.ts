import { createExecutionContext, env } from "cloudflare:test";
import { runtimeModule, sdkModules } from "virtual:code-agent-sdk";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { CODE_AGENT_BASE_URL_PLACEHOLDER } from "@shared/community-endpoints.ts";
import { communityEndpoint } from "@shared/db/better-auth.ts";
import {
    createTestApiKey,
    createTestUser,
} from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { adminRoutes } from "../src/routes/admin.ts";

afterEach(() => vi.unstubAllGlobals());

const bindings = {
    ...env,
    ENVIRONMENT: "test",
    CLOUDFLARE_ACCOUNT_ID: "test-account",
    CODE_AGENT_DEPLOY_API_TOKEN: "test-deploy-token",
    CODE_AGENT_DISPATCH_NAMESPACE: "test-code-agents",
};

const sync = (id: string, key?: string, workerEnv = bindings) =>
    worker.fetch(
        new Request(`http://localhost:3000/api/account/agents/${id}/sync`, {
            method: "POST",
            headers: key ? { Authorization: `Bearer ${key}` } : {},
        }),
        workerEnv,
        createExecutionContext(),
    );

describe("code agent sync", () => {
    it.each(["Same description", "Updated description"])(
        "refreshes the platform runtime at the same owner commit (%s)",
        async (description) => {
            const id = crypto.randomUUID();
            const commit = "a".repeat(40);
            const repository = "https://github.com/example/agent";
            const { key, userId } = await createTestApiKey({
                accountPermissions: ["keys"],
            });
            await drizzle(env.DB)
                .insert(communityEndpoint)
                .values({
                    id,
                    ownerUserId: userId,
                    name: "agent",
                    title: "agent",
                    description: "Same description",
                    type: "code_agent",
                    baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
                    upstreamModel: id,
                    payload: JSON.stringify({
                        repository,
                        deployedCommitSha: commit,
                    }),
                    updatedAt: new Date(Date.now() - 60_000),
                });

            const calls: string[] = [];
            let uploaded: FormData | undefined;
            vi.stubGlobal("fetch", async (input, init) => {
                const url = String(input);
                calls.push(url);
                if (url === "https://api.github.com/repos/example/agent") {
                    return Response.json({
                        name: "agent",
                        full_name: "example/agent",
                        description,
                        private: false,
                    });
                }
                if (url.endsWith("/commits/HEAD")) {
                    return Response.json({ sha: commit });
                }
                if (url.startsWith("https://raw.githubusercontent.com/")) {
                    expect(url).toBe(
                        `https://raw.githubusercontent.com/example/agent/${commit}/agent.ts`,
                    );
                    return new Response(
                        "export default () => new Response('agent');",
                    );
                }
                expect(url).toContain(`/scripts/${id}`);
                expect(init.method).toBe("PUT");
                uploaded = init.body;
                return Response.json({ success: true });
            });

            const response = await sync(id, key);
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({
                updated: true,
                deployedCommitSha: commit,
            });
            expect(calls).toHaveLength(4);
            expect(
                await (
                    uploaded?.get("runtime.mjs") as Blob | undefined
                )?.text(),
            ).toBe(runtimeModule);
            for (const [name, source] of Object.entries(sdkModules)) {
                expect(
                    await (uploaded?.get(name) as Blob | undefined)?.text(),
                ).toBe(source);
            }

            const throttled = await sync(id, key);
            expect(throttled.status).toBe(429);
            expect(calls).toHaveLength(4);
        },
    );

    it("deploys once when one agent is synced concurrently", async () => {
        const id = crypto.randomUUID();
        const commit = "c".repeat(40);
        const { key, userId } = await createTestApiKey({
            accountPermissions: ["keys"],
        });
        await drizzle(env.DB)
            .insert(communityEndpoint)
            .values({
                id,
                ownerUserId: userId,
                name: "agent",
                title: "agent",
                type: "code_agent",
                baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
                upstreamModel: id,
                payload: JSON.stringify({
                    repository: "https://github.com/example/agent",
                    deployedCommitSha: commit,
                }),
                updatedAt: new Date(Date.now() - 60_000),
            });

        let deploys = 0;
        vi.stubGlobal("fetch", async (input) => {
            const url = String(input);
            if (url.endsWith("/commits/HEAD")) {
                return Response.json({ sha: commit });
            }
            if (url.startsWith("https://api.github.com/")) {
                return Response.json({
                    name: "agent",
                    full_name: "example/agent",
                    description: null,
                    private: false,
                });
            }
            if (url.startsWith("https://raw.githubusercontent.com/")) {
                return new Response("export default () => new Response('a');");
            }
            deploys++;
            return Response.json({ success: true });
        });

        const responses = await Promise.all(
            Array.from({ length: 5 }, () => sync(id, key)),
        );
        expect(responses.map((response) => response.status).sort()).toEqual([
            200, 429, 429, 429, 429,
        ]);
        expect(deploys).toBe(1);
    });
});

describe("code agent sync access", () => {
    it("syncs only with the owner's account:keys key and counts only claimed syncs toward the total", async () => {
        const id = crypto.randomUUID();
        const owner = await createTestApiKey({ accountPermissions: ["keys"] });
        const unscoped = await createTestApiKey({ userId: owner.userId });
        const other = await createTestApiKey({ accountPermissions: ["keys"] });
        await drizzle(env.DB)
            .insert(communityEndpoint)
            .values({
                id,
                ownerUserId: owner.userId,
                name: "agent",
                title: "agent",
                type: "code_agent",
                baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
                upstreamModel: id,
                payload: JSON.stringify({
                    repository: "https://github.com/example/agent",
                    deployedCommitSha: "d".repeat(40),
                }),
                updatedAt: new Date(Date.now() - 60_000),
            });
        // An agent the owner calls gets a run token for the owner's key.
        const runToken = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: owner.id,
            parentRequestId: crypto.randomUUID(),
        });
        const limit = vi.fn(async ({ key }: { key: string }) => ({
            success: key !== "agent-sync:all",
        }));
        const flooded = { ...bindings, ACTION_RATE_LIMITER: { limit } };
        const upstream = vi.fn();
        vi.stubGlobal("fetch", upstream);

        expect((await sync(id, undefined, flooded)).status).toBe(401);
        expect((await sync(id, unscoped.key, flooded)).status).toBe(403);
        expect((await sync(id, runToken, flooded)).status).toBe(403);
        expect((await sync(id, other.key, flooded)).status).toBe(404);
        expect(limit).not.toHaveBeenCalledWith({ key: "agent-sync:all" });
        const response = await sync(id, owner.key, flooded);
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
        expect(upstream).not.toHaveBeenCalled();
    });
});

describe("admin code agent redeploy", () => {
    it("re-uploads every code agent at its pinned commit and reports failures", async () => {
        const commit = "b".repeat(40);
        const ids = [crypto.randomUUID(), crypto.randomUUID()];
        const ownerUserId = await createTestUser();
        await drizzle(env.DB)
            .insert(communityEndpoint)
            .values(
                ids.map((id, index) => ({
                    id,
                    ownerUserId,
                    name: `redeploy-${index}`,
                    title: "agent",
                    type: "code_agent" as const,
                    baseUrl: CODE_AGENT_BASE_URL_PLACEHOLDER,
                    upstreamModel: id,
                    payload: JSON.stringify({
                        repository: `https://github.com/example/agent-${index}`,
                        deployedCommitSha: commit,
                    }),
                })),
            );

        const uploads: string[] = [];
        vi.stubGlobal("fetch", async (input, init) => {
            const url = String(input);
            if (url.startsWith("https://raw.githubusercontent.com/")) {
                expect(url).toContain(`/${commit}/agent.ts`);
                return url.includes("/agent-1/")
                    ? new Response(null, { status: 404 })
                    : new Response("export default () => new Response('a');");
            }
            expect(init.method).toBe("PUT");
            uploads.push(url);
            return Response.json({ success: true });
        });

        const response = await adminRoutes.request(
            "/code-agents/redeploy",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${env.PLN_ENTER_TOKEN}` },
            },
            {
                ...env,
                CLOUDFLARE_ACCOUNT_ID: "test-account",
                CODE_AGENT_DEPLOY_API_TOKEN: "test-deploy-token",
                CODE_AGENT_DISPATCH_NAMESPACE: "test-code-agents",
            },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            redeployed: 1,
            failed: [
                {
                    id: ids[1],
                    error: "agent.ts was not found at the repository root",
                },
            ],
        });
        expect(uploads).toHaveLength(1);
        expect(uploads[0]).toContain(`/scripts/${ids[0]}`);
    });
});
