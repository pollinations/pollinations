import { createExecutionContext, env } from "cloudflare:test";
import { COMMUNITY_ENDPOINT_PRICE_FIELDS } from "@shared/community-endpoints.ts";
import { communityEndpointModelConfig } from "../src/text/communityEndpoint.ts";
import {
    AGENT_RUN_TOKEN_TTL_SECONDS,
    MAX_AGENT_CALL_DEPTH,
    signAgentRunToken,
    verifyAgentRunToken,
    verifyGrantAgent,
} from "@shared/auth/agent-run-token.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import { atomicReserveApiKeyBalance } from "@shared/billing/deduction.ts";
import { handleBalanceDeduction } from "@shared/billing/track-helpers.ts";
import type { CommunityEndpointRuntime } from "@shared/community-endpoints.ts";
import { apikey as apiKeyTable } from "@shared/db/better-auth.ts";
import {
    createTestApiKey,
    RESTRICTED_TEXT_TEST_MODEL,
    test,
} from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { expect } from "vitest";
import { type AuthEnv, auth } from "@/middleware/auth.ts";

const authProbe = new Hono<AuthEnv>().use("*", auth()).get("/", (c) =>
    c.json({
        userId: c.var.auth.user?.id ?? null,
        apiKeyId: c.var.auth.apiKey?.id ?? null,
        pollenBalance: c.var.auth.apiKey?.pollenBalance ?? null,
        permissions: c.var.auth.apiKey?.permissions ?? null,
        agentRun: c.var.auth.agentRun ?? null,
    }),
);

function communityProbe(type: CommunityEndpointRuntime["type"] = "proxy") {
    return new Hono<AuthEnv>()
        .use("*", auth())
        .use("*", async (c, next) => {
            c.set("model", {
                requested: "Itachi-1824/polli",
                resolved: "Itachi-1824/polli",
                definition: { category: "text", aliases: [] },
                communityEndpoint: {
                    id: "managed-agent-id",
                    modelId: "Itachi-1824/polli",
                    type,
                } as unknown as CommunityEndpointRuntime,
            });
            await next();
        })
        .get("/", (c) => {
            c.var.auth.requireModelAccess();
            return c.text("ok");
        });
}

async function runTokenFor(parentApiKeyId: string, managedAgentId?: string) {
    return signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId,
        parentRequestId: crypto.randomUUID(),
        managedAgentId,
    });
}

async function probe(app: Hono<AuthEnv>, url: string, token?: string) {
    return app.fetch(
        new Request(url, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        }),
        env,
        createExecutionContext(),
    );
}

test("keeps the parent key's generation limits but not account permissions", async () => {
    const parent = await createTestApiKey({
        allowedModels: [RESTRICTED_TEXT_TEST_MODEL],
        accountPermissions: ["usage", "machines"],
        pollenBudget: 42,
        user: { tierBalance: 100 },
    });
    const token = await runTokenFor(parent.id);
    expect(token).toMatch(/^ag_/);
    expect(token).not.toContain(parent.key);

    const response = await probe(
        authProbe,
        "https://gen.pollinations.ai/",
        token,
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
        userId: parent.userId,
        apiKeyId: parent.id,
        pollenBalance: 42,
        permissions: { models: [RESTRICTED_TEXT_TEST_MODEL] },
        agentRun: { parentApiKeyId: parent.id },
    });
    expect(result).not.toHaveProperty("permissions.account");
});

test("preserves the managed agent scope", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });
    const token = await runTokenFor(parent.id, "managed-agent-id");

    const response = await probe(
        authProbe,
        "https://gen.pollinations.ai/",
        token,
    );
    expect(await response.json()).toMatchObject({
        agentRun: {
            parentApiKeyId: parent.id,
            managedAgentId: "managed-agent-id",
        },
    });
});

test("a busy agent run reuses its parent key's row for a moment", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });
    const token = await runTokenFor(parent.id);
    const url = `https://gen.pollinations.ai/?run=${crypto.randomUUID()}`;
    expect((await probe(authProbe, url, token)).status).toBe(200);
    // Let the remembered row land before the parent key changes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await drizzle(env.DB)
        .update(apiKeyTable)
        .set({ enabled: false })
        .where(eq(apiKeyTable.id, parent.id));

    // Served from the 2 s memo without reading D1, like an API key.
    const remembered = await probe(authProbe, url, token);
    expect(await remembered.json()).toMatchObject({ apiKeyId: parent.id });
});

test("surfaces the parent request id", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });

    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: "req-abc",
    });
    const body = await (
        await probe(authProbe, "https://gen.pollinations.ai/", token)
    ).json();
    expect(body).toMatchObject({ agentRun: { parentRequestId: "req-abc" } });
});

test("a refusal during an agent run names the agent in a signed grant link", async () => {
    const parent = await createTestApiKey({
        allowedModels: ["image"],
        user: { tierBalance: 100 },
    });
    const agent = "community/alice/research-buddy";
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
        agentModelId: agent,
    });

    const response = await probe(
        communityProbe(),
        "https://gen.pollinations.ai/",
        token,
    );
    expect(response.status).toBe(403);
    const link = new URL(
        (await response.text()).match(/https:\/\/\S+/)?.[0] ?? "",
    );
    expect(link.pathname).toBe("/grant");
    expect(link.searchParams.get("agent")).toBe(agent);

    const signed = {
        secret: env.BETTER_AUTH_SECRET,
        apiKeyId: parent.id,
        grant: { category: "text" },
        agent,
        sig: link.searchParams.get("sig") ?? "",
    };
    expect(verifyGrantAgent(signed)).toBe(true);
    // The link passes through the agent. Its signature covers the agent, the
    // key and the grant, so none of them can be swapped.
    expect(
        verifyGrantAgent({ ...signed, agent: "community/pollinations/floret" }),
    ).toBe(false);
    expect(
        verifyGrantAgent({ ...signed, grant: { permission: "machines" } }),
    ).toBe(false);
    expect(verifyGrantAgent({ ...signed, apiKeyId: "other-key" })).toBe(false);
});

test("agent run tokens can call community models and agents", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });
    const token = await runTokenFor(parent.id);

    const communityResponse = await probe(
        communityProbe(),
        "https://gen.pollinations.ai/",
        token,
    );
    expect(communityResponse.status).toBe(200);

    const agentResponse = await probe(
        communityProbe("prompt_agent"),
        "https://gen.pollinations.ai/",
        token,
    );
    expect(agentResponse.status).toBe(200);

    const delegatedAgentResponse = await probe(
        communityProbe("endpoint_agent"),
        "https://gen.pollinations.ai/",
        token,
    );
    expect(delegatedAgentResponse.status).toBe(200);
});

test("is rejected as a query parameter", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });
    const token = await runTokenFor(parent.id);

    // Spend credentials must not land in access logs or browser history.
    const response = await probe(
        authProbe,
        `https://gen.pollinations.ai/?key=${token}`,
    );
    expect(await response.json()).toMatchObject({
        userId: null,
        apiKeyId: null,
    });
});

test("parent key revocation immediately invalidates an agent run token", async () => {
    const parent = await createTestApiKey({ user: { tierBalance: 100 } });
    const token = await runTokenFor(parent.id);

    await drizzle(env.DB)
        .update(apiKeyTable)
        .set({ enabled: false })
        .where(eq(apiKeyTable.id, parent.id));

    const response = await probe(
        authProbe,
        "https://gen.pollinations.ai/",
        token,
    );
    expect(await response.json()).toMatchObject({
        userId: null,
        apiKeyId: null,
    });
});

test("spends the parent key's budget and the parent user's wallet", async () => {
    // The design claim this file exists to prove: billing never learns run
    // tokens exist. Resolving one has to move the same two balances a request
    // with the parent key itself would have moved.
    const parent = await createTestApiKey({
        pollenBudget: 5,
        user: { tierBalance: 2 },
    });
    const token = await runTokenFor(parent.id);
    const probed = (await (
        await probe(authProbe, "https://gen.pollinations.ai/", token)
    ).json()) as {
        userId: string;
        apiKeyId: string;
        pollenBalance: number;
    };

    const db = drizzle(env.DB);
    const { reserved } = await atomicReserveApiKeyBalance(
        db,
        probed.apiKeyId,
        1,
    );
    await handleBalanceDeduction({
        db,
        isBilledUsage: true,
        totalPrice: 1,
        userId: probed.userId,
        apiKeyId: probed.apiKeyId,
        apiKeyPollenBalance: probed.pollenBalance,
        apiKeyReservedAmount: reserved,
    });

    expect((await getUserBalance(db, parent.userId)).tierBalance).toBeCloseTo(
        1,
        10,
    );
    const row = await db
        .select({ pollenBalance: apiKeyTable.pollenBalance })
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, parent.id))
        .get();
    expect(row?.pollenBalance).toBeCloseTo(4, 10);
});

test("rejects tampered, expired and malformed agent run tokens", async () => {
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: "parent-key-id",
        parentRequestId: "parent-request-id",
        expiresIn: 30,
        now: 1_000,
    });
    const parts = token.slice(3).split(".");
    parts[2] = `${parts[2].startsWith("a") ? "b" : "a"}${parts[2].slice(1)}`;

    await expect(
        verifyAgentRunToken(
            `ag_${parts.join(".")}`,
            env.BETTER_AUTH_SECRET,
            1_001,
        ),
    ).rejects.toThrow();
    await expect(
        verifyAgentRunToken(token, env.BETTER_AUTH_SECRET, 1_036),
    ).rejects.toThrow();
    await expect(
        signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: "parent-key-id",
            parentRequestId: "parent-request-id",
            expiresIn: AGENT_RUN_TOKEN_TTL_SECONDS + 1,
        }),
    ).rejects.toThrow("Invalid agent run token lifetime");
    // Correctly signed but missing the subject: the signature proves origin, it
    // does not prove the payload has the shape the auth layer reads.
    const malformedJwt = await new SignJWT({ version: 1 })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setIssuer("gen.pollinations.ai")
        .setAudience("pollinations-api")
        .setJti("run-id")
        .setIssuedAt(1_000)
        .setExpirationTime(1_000 + AGENT_RUN_TOKEN_TTL_SECONDS)
        .sign(
            new TextEncoder().encode(
                `pollinations-agent-run-token:v1\0${env.BETTER_AUTH_SECRET}`,
            ),
        );
    await expect(
        verifyAgentRunToken(
            `ag_${malformedJwt}`,
            env.BETTER_AUTH_SECRET,
            1_001,
        ),
    ).rejects.toThrow("Invalid agent run token claims");

    // The parent request id is what groups a run's generations, so a token
    // that cannot be attributed is rejected rather than billed untagged.
    for (const payload of [
        { version: 1 },
        { version: 1, parentRequestId: "" },
    ]) {
        const untagged = await new SignJWT(payload)
            .setProtectedHeader({ alg: "HS256", typ: "JWT" })
            .setIssuer("gen.pollinations.ai")
            .setAudience("pollinations-api")
            .setSubject("parent-key-id")
            .setJti("run-id")
            .setIssuedAt(1_000)
            .setExpirationTime(1_000 + AGENT_RUN_TOKEN_TTL_SECONDS)
            .sign(
                new TextEncoder().encode(
                    `pollinations-agent-run-token:v1\0${env.BETTER_AUTH_SECRET}`,
                ),
            );
        await expect(
            verifyAgentRunToken(
                `ag_${untagged}`,
                env.BETTER_AUTH_SECRET,
                1_001,
            ),
        ).rejects.toThrow("Invalid agent run token claims");
    }
});

test("delegated agent tokens enforce recursion cycle detection and maximum call depth", async () => {
    const makeAgent = (modelId: string) => ({
        id: `id-${modelId}`,
        modelId,
        type: "code_agent" as const,
        api: "responses" as const,
        baseUrl: "",
        upstreamModel: `id-${modelId}`,
        bearerTokenCiphertext: "",
        ...Object.fromEntries(COMMUNITY_ENDPOINT_PRICE_FIELDS.map((f) => [f.key, 0])),
        ownerUserId: "owner-1",
        visibility: "private" as const,
        status: "active" as const,
    });

    // Hop 1: top-level caller invokes agent-a -> callChain = ["agent-a"]
    const hop1 = await communityEndpointModelConfig({
        endpoint: makeAgent("agent-a") as never,
        secret: env.BETTER_AUTH_SECRET,
        parentRequestId: "req-1",
        parentApiKeyId: "key-1",
    });
    const claims1 = await verifyAgentRunToken(
        hop1.authKey as string,
        env.BETTER_AUTH_SECRET,
    );
    expect(claims1.callChain).toEqual(["agent-a"]);

    // Direct self-recursion: agent-a -> agent-a must be rejected (400)
    await expect(
        communityEndpointModelConfig({
            endpoint: makeAgent("agent-a") as never,
            secret: env.BETTER_AUTH_SECRET,
            parentRequestId: "req-2",
            parentApiKeyId: "key-1",
            parentAgentRun: claims1,
        }),
    ).rejects.toThrow(/cycle/i);

    // Hop 2: agent-a -> agent-b succeeds -> callChain = ["agent-a", "agent-b"]
    const hop2 = await communityEndpointModelConfig({
        endpoint: makeAgent("agent-b") as never,
        secret: env.BETTER_AUTH_SECRET,
        parentRequestId: "req-2",
        parentApiKeyId: "key-1",
        parentAgentRun: claims1,
    });
    const claims2 = await verifyAgentRunToken(
        hop2.authKey as string,
        env.BETTER_AUTH_SECRET,
    );
    expect(claims2.callChain).toEqual(["agent-a", "agent-b"]);

    // Mutual recursion: agent-a -> agent-b -> agent-a must be rejected (400)
    await expect(
        communityEndpointModelConfig({
            endpoint: makeAgent("agent-a") as never,
            secret: env.BETTER_AUTH_SECRET,
            parentRequestId: "req-3",
            parentApiKeyId: "key-1",
            parentAgentRun: claims2,
        }),
    ).rejects.toThrow(/cycle/i);

    // Depth cap: chain of MAX_AGENT_CALL_DEPTH distinct agents cannot delegate further
    let currentClaims = claims2;
    for (let i = 3; i <= MAX_AGENT_CALL_DEPTH; i += 1) {
        const next = await communityEndpointModelConfig({
            endpoint: makeAgent(`agent-${i}`) as never,
            secret: env.BETTER_AUTH_SECRET,
            parentRequestId: `req-${i}`,
            parentApiKeyId: "key-1",
            parentAgentRun: currentClaims,
        });
        currentClaims = await verifyAgentRunToken(
            next.authKey as string,
            env.BETTER_AUTH_SECRET,
        );
    }
    expect(currentClaims.callChain).toHaveLength(MAX_AGENT_CALL_DEPTH);

    await expect(
        communityEndpointModelConfig({
            endpoint: makeAgent("agent-overflow") as never,
            secret: env.BETTER_AUTH_SECRET,
            parentRequestId: "req-overflow",
            parentApiKeyId: "key-1",
            parentAgentRun: currentClaims,
        }),
    ).rejects.toThrow(/Maximum agent call depth/i);
});
