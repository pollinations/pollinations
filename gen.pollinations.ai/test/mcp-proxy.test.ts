import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { PREPAID_KEY_REFUSAL } from "@shared/auth/api-key-metadata.ts";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { heldFromKey } from "@shared/billing/wallet-holds.ts";
import { apikey } from "@shared/db/better-auth.ts";
import { myMcpServer } from "@shared/db/my-mcp-servers.ts";
import { MCP_MAX_BODY_BYTES } from "@shared/mcp-request.ts";
import { withMcpUsageHeaders } from "@shared/mcp-usage.ts";
import {
    MCP_SERVERS,
    MCP_USAGE_HEADERS,
    type McpServerDefinition,
} from "@shared/registry/mcp.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import {
    createTestApiKey,
    createTestUser,
    test,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import { expect, onTestFinished } from "vitest";
import worker from "../src/index.ts";

const MCP_REQUEST = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
        name: "listModels",
        arguments: {},
    },
};

test.for(["staging", "production"] as const)(
    "publishes Code Mode for external agents in %s",
    async (environment) => {
        const prefix = environment === "staging" ? "staging." : "";
        const origin = `https://${prefix}gen.pollinations.ai`;
        const endpoint = `${origin}/mcp/pollinations-code`;
        const fetchPath = async (path: string) => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(origin + path),
                { ...env, ENVIRONMENT: environment },
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return response;
        };
        for (const path of [
            "/mcp",
            "/.well-known/ai-catalog.json",
            "/.well-known/ard.json",
        ]) {
            expect(await (await fetchPath(path)).text()).toContain(endpoint);
        }
        const card = await fetchPath("/mcp/pollinations-code/server-card");
        expect(card.status).toBe(200);
        expect((await fetchPath("/mcp/pollinations-code")).status).toBe(401);
    },
);

test("limits FFmpeg calls per account across its keys and separately per account", async () => {
    const first = await createTestApiKey({ user: { packBalance: 10 } });
    const second = await createTestApiKey({ userId: first.userId });
    const other = await createTestApiKey({ user: { packBalance: 10 } });
    // The test environment allows 10 FFmpeg calls per minute per account.
    for (let i = 0; i < 5; i++) {
        expect((await toolCall("ffmpeg", first.key, "runFfmpeg")).status).toBe(
            200,
        );
        expect(
            (await toolCall("ffmpeg", second.key, "probeMedia")).status,
        ).toBe(200);
    }
    const limited = await toolCall("ffmpeg", second.key, "runFfmpeg");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect((await toolCall("ffmpeg", other.key, "runFfmpeg")).status).toBe(200);
});

test("requires a funded direct key and shares the code execution limit across an account’s keys", async () => {
    const funded = await createTestApiKey({ user: { tierBalance: 1 } });
    const empty = await createTestApiKey({
        user: { tierBalance: 1 },
        pollenBudget: 0,
    });
    const wallet = await createTestApiKey();
    const secondKey = await createTestApiKey({ userId: funded.userId });
    const otherAccount = await createTestApiKey({ user: { tierBalance: 1 } });
    const production = {
        ...env,
        ENVIRONMENT: "production" as const,
    };
    const call = async (key: string, method = "tools/call") => {
        const ctx = createExecutionContext();
        const res = await worker.fetch(
            new Request("https://gen.pollinations.ai/mcp/pollinations-code", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method,
                    ...(method === "tools/call"
                        ? {
                              params: {
                                  name: "code",
                                  arguments: { code: "async () => 1" },
                              },
                          }
                        : {}),
                }),
            }),
            production,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return res;
    };
    const session = await signSessionToken(production, funded.userId);
    const agent = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: funded.id,
        parentRequestId: crypto.randomUUID(),
        managedAgentId: "agent-listing-id",
    });
    expect((await call("sk_invalid")).status).toBe(401);
    expect((await call(session)).status).toBe(401);
    expect((await call(empty.key)).status).toBe(402);
    expect((await call(wallet.key)).status).toBe(402);
    expect((await call(wallet.key, "tools/list")).status).toBe(200);
    const execution = await call(funded.key);
    expect(execution.status).toBe(200);
    expect(await execution.json()).toEqual({
        authorization: `Bearer ${funded.key}`,
    });
    // Ten runs per account per minute, whichever of its keys or agent runs
    // sends them.
    for (let run = 2; run <= 9; run++) {
        const key = run % 2 ? funded.key : secondKey.key;
        expect((await call(key)).status).toBe(200);
    }
    const agentRun = await call(agent);
    expect(agentRun.status).toBe(200);
    expect(await agentRun.json()).toEqual({ authorization: `Bearer ${agent}` });
    const limited = await call(funded.key);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect((await call(secondKey.key)).status).toBe(429);
    expect((await call(otherAccount.key)).status).toBe(200);
    expect(await getUserBalance(drizzle(env.DB), funded.userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("accepts a case-insensitive bearer scheme and extra whitespace", async () => {
    const { key } = await createTestApiKey();
    for (const authorization of [
        `bearer ${key}`,
        `Bearer    ${key}`,
        `BEARER\t${key}`,
    ]) {
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/calculators",
            {
                method: "POST",
                headers: {
                    Authorization: authorization,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/list",
                }),
            },
        );
        expect(response.status).toBe(200);
    }
});

test("lists the MCP servers exposed through Gen", async () => {
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        data: [
            {
                id: "pollinations",
                alpha: true,
                name: "Pollinations",
                description:
                    "Access Pollinations models and API capabilities through agent tools.",
                url: "https://gen.pollinations.ai/mcp/pollinations",
                pricing: {
                    description:
                        "Generation tools use each selected model's listed rate. Discovery and account tools are free.",
                    rates: [],
                },
            },
            {
                id: "ask-jev",
                alpha: true,
                name: "Ask Jev",
                description:
                    "Evaluate state with typed choice, score, and probability questions.",
                url: "https://gen.pollinations.ai/mcp/ask-jev",
                pricing: {
                    description:
                        "Decision tools use the selected decision model's listed rate, Jev by default. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "ffmpeg",
                alpha: true,
                name: "FFmpeg",
                description:
                    "Trim, convert, resize, compress, and remix audio and video.",
                url: "https://gen.pollinations.ai/mcp/ffmpeg",
                pricing: {
                    rates: [
                        {
                            name: "cloudflare.container.basic_runtime.v1",
                            label: "Runtime",
                            kind: "compute",
                            price: "0.00000778",
                            currency: "pollen",
                            quantity: 1,
                            unit: "second",
                        },
                    ],
                },
            },
            {
                id: "exa",
                alpha: true,
                name: "Exa Search",
                description:
                    "Search the live web and fetch clean content from source pages.",
                url: "https://gen.pollinations.ai/mcp/exa",
                pricing: {
                    rates: [
                        {
                            name: "exa.search.v1",
                            label: "Search",
                            kind: "search_request",
                            price: "0.007",
                            currency: "pollen",
                            quantity: 1,
                            unit: "request",
                            suffix: "up to 10 results",
                        },
                        {
                            name: "exa.contents.text.v1",
                            label: "Fetch",
                            kind: "page",
                            price: "0.001",
                            currency: "pollen",
                            quantity: 1,
                            unit: "page",
                        },
                    ],
                },
            },
            {
                id: "composio",
                alpha: true,
                name: "Connectors",
                description:
                    "Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio. Each user connects their own accounts when needed.",
                url: "https://gen.pollinations.ai/mcp/composio",
                pricing: {
                    description: "Launch price",
                    rates: [
                        {
                            name: "composio.tool_call.v1",
                            label: "Tool call",
                            kind: "tool_call",
                            price: "0.0002",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "computer",
                alpha: true,
                name: "Computer",
                description:
                    "A private persistent computer: files that survive between runs, a bash shell and JavaScript.",
                url: "https://gen.pollinations.ai/mcp/computer",
                pricing: {
                    description: "Preview price",
                    rates: [
                        {
                            name: "computer.tool_call.v1",
                            label: "Tool call",
                            kind: "tool_call",
                            price: "0.0002",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "machines",
                alpha: true,
                name: "Machines",
                description:
                    "Start, pause, resume, and run commands and file operations in Linux sandboxes.",
                url: "https://gen.pollinations.ai/mcp/machines",
                pricing: {
                    description:
                        "Sandboxes bill per running second while active; paused sandboxes cost nothing. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "calculators",
                alpha: true,
                name: "Calculators",
                description:
                    "Time, cron schedules, Unicode, color contrast, QR codes, hashes, version ordering, and ECB rates.",
                url: "https://gen.pollinations.ai/mcp/calculators",
                pricing: {
                    description: "Local utilities and public ECB rates. Free.",
                    rates: [],
                },
            },
            {
                id: "network",
                alpha: true,
                name: "Network",
                description:
                    "Public DNS records, HTTP diagnostics, IPv4/IPv6 subnets and RDAP registration data.",
                url: "https://gen.pollinations.ai/mcp/network",
                pricing: {
                    description: "Network diagnostics. Free.",
                    rates: [],
                },
            },
            {
                id: "packages",
                alpha: true,
                name: "Packages",
                description:
                    "Package versions, known vulnerabilities and public Hugging Face models and Spaces.",
                url: "https://gen.pollinations.ai/mcp/packages",
                pricing: {
                    description: "Public registry lookups. Free.",
                    rates: [],
                },
            },
            {
                id: "news",
                alpha: true,
                name: "News & Feeds",
                description:
                    "Hacker News, RSS/Atom feeds, archived snapshots and USGS earthquakes.",
                url: "https://gen.pollinations.ai/mcp/news",
                pricing: {
                    description: "Free public sources. Upstream limits apply.",
                    rates: [],
                },
            },
            {
                id: "research",
                alpha: true,
                name: "Research",
                description:
                    "Wikipedia, Wiktionary, Wikidata, RFCs, biomedical literature, arXiv, Crossref and World Bank data.",
                url: "https://gen.pollinations.ai/mcp/research",
                pricing: {
                    description:
                        "Research lookups are free. No additional MCP fee.",
                    rates: [],
                },
            },
            {
                id: "pollinations-code",
                alpha: true,
                name: "Pollinations Code",
                description:
                    "Run JavaScript that combines the tools of every other hosted MCP server.",
                url: "https://gen.pollinations.ai/mcp/pollinations-code",
                pricing: {
                    description:
                        "Each call inside the code is billed at that server's rate. No additional execution fee.",
                    rates: [],
                },
            },
            {
                id: "repo",
                alpha: true,
                name: "Pollinations Repo",
                description:
                    "Keyword and semantic search plus file reading over the pollinations/pollinations repository on main.",
                url: "https://gen.pollinations.ai/mcp/repo",
                pricing: {
                    rates: [
                        {
                            name: "repo.search.v1",
                            label: "Search",
                            kind: "search_request",
                            price: "0",
                            currency: "pollen",
                            quantity: 1,
                            unit: "request",
                            suffix: "up to 10 results",
                        },
                        {
                            name: "repo.read_file.v1",
                            label: "Read file",
                            kind: "tool_call",
                            price: "0",
                            currency: "pollen",
                            quantity: 1,
                            unit: "call",
                        },
                    ],
                },
            },
            {
                id: "visuals",
                alpha: true,
                name: "Visuals",
                description:
                    "Render charts, Mermaid diagrams and tables as hosted PNG images.",
                url: "https://gen.pollinations.ai/mcp/visuals",
                pricing: {
                    rates: [
                        {
                            name: "cloudflare.browser_run.v1",
                            label: "Rendering",
                            kind: "compute",
                            price: "0.000025",
                            currency: "pollen",
                            quantity: 1,
                            unit: "second",
                        },
                    ],
                },
            },
        ],
    });
});

test("routes Pollinations MCP with caller authorization for downstream billing", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/pollinations",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "pollinations proxied" }],
        },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("routes Ask Jev with caller authorization without an extra MCP debit", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
            name: "jev_decide",
            arguments: {
                state: "The invoice is paid.",
                questions: {
                    paid: { type: "noul", instructions: "Is it paid?" },
                },
            },
        },
    };
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ask-jev",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
        },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        pathname: "/",
        authorization: `Bearer ${key}`,
        cookie: null,
        payload,
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test("routes Machines with caller authorization without an extra MCP debit", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_sandboxes", arguments: {} },
    };
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/machines",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
        },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        pathname: "/",
        authorization: `Bearer ${key}`,
        cookie: null,
        payload,
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
});

test.for(MCP_SERVERS.map(({ id }) => id))(
    "requires a Pollinations credential before invoking %s",
    async (serverId) => {
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(response.status).toBe(401);
    },
);

test.for(
    MCP_SERVERS.filter(
        (server: McpServerDefinition) =>
            server.billing === "downstream" &&
            server.forwardAuthorization !== true,
    ).map(({ id }) => id),
)(
    "free %s strips caller credentials and remains callable with zero balance",
    async (serverId) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const payload = {
            ...MCP_REQUEST,
            params: { name: "opaque_proxy_test", arguments: {} },
        };
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    Cookie: "session=private",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
            },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            pathname: "/",
            authorization: null,
            cookie: null,
            payload,
        });
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: 0,
            packBalance: 0,
        });
    },
);

test("proxies FFmpeg without caller credentials and bills reported usage", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "ffmpeg proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.75,
    });
});

test("bills Visuals' reported browser time from the paid balance", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/visuals",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "visuals proxied" }] },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.875,
    });
});

test("proxies Exa without caller credentials and bills reported usage", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp/exa", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            Cookie: "session=private",
            "Content-Type": "application/json",
        },
        body: JSON.stringify(MCP_REQUEST),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "exa proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.993,
    });
});

function exaSearch(key: string) {
    return new Request("https://gen.pollinations.ai/mcp/exa", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            ...MCP_REQUEST,
            params: {
                name: "web_search_exa",
                arguments: { query: "test" },
            },
        }),
    });
}

/** What the key can still spend: its budget less what running holds set aside. */
async function keyBudget(id: string) {
    const key = await drizzle(env.DB)
        .select({
            remaining: sql<
                number | null
            >`ROUND(${apikey.pollenBalance} - ${heldFromKey(id)}, 8)`,
        })
        .from(apikey)
        .where(eq(apikey.id, id))
        .get();
    return key?.remaining;
}

function walletHoldAmount(userId: string) {
    return env.DB.prepare("SELECT amount FROM wallet_hold WHERE user_id = ?")
        .bind(userId)
        .first<number>("amount");
}

test("concurrent fixed-price MCP calls share a finite key budget", async () => {
    const { key, id, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        pollenBudget: 0.007,
    });
    const results = await Promise.all([
        SELF.fetch(exaSearch(key)),
        SELF.fetch(exaSearch(key)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 402]);
    expect(await getUserBalance(drizzle(env.DB), userId)).toMatchObject({
        packBalance: 0.993,
    });
    expect(await keyBudget(id)).toBe(0);
    expect(await walletHoldAmount(userId)).toBeNull();
});

function toolCall(server: string, key: string, name: string) {
    return SELF.fetch(`https://gen.pollinations.ai/mcp/${server}`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...MCP_REQUEST, params: { name } }),
    });
}

test("concurrent receipt-priced MCP calls take what a finite key budget has left, then stop", async () => {
    const { key, id, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        pollenBudget: 0.3,
    });
    // Neither cost is known up front: the second call sets aside the $0.05
    // the first leaves, and its receipt overruns the key like a last request.
    const results = await Promise.all([
        toolCall("ffmpeg", key, "runFfmpeg"),
        toolCall("ffmpeg", key, "runFfmpeg"),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await getUserBalance(drizzle(env.DB), userId)).toMatchObject({
        packBalance: 0.5,
    });
    expect(await keyBudget(id)).toBeCloseTo(-0.2, 8);
    expect((await toolCall("ffmpeg", key, "runFfmpeg")).status).toBe(402);
    expect(await walletHoldAmount(userId)).toBeNull();
});

test("Computer commands set aside only their price from a key budget", async () => {
    const { key, id, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        pollenBudget: 0.0004,
    });
    const results = await Promise.all([
        toolCall("computer", key, "bash"),
        toolCall("computer", key, "javascript"),
        toolCall("computer", key, "bash"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 402]);
    expect(await keyBudget(id)).toBe(0);
    expect(await walletHoldAmount(userId)).toBeNull();
});

test("Connectors discovery holds nothing, so it works from an empty wallet", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 0 },
        pollenBudget: 0.01,
    });
    const response = await toolCall("composio", key, "COMPOSIO_SEARCH_TOOLS");
    expect(response.status).toBe(200);
    expect(await walletHoldAmount(userId)).toBeNull();
});

test.each([
    { outcome: "rejected fetch", status: 503 },
    { outcome: "invalid receipt", status: 502 },
    { outcome: "zero-cost error receipt", status: 200 },
    { outcome: "key deleted", status: 204 },
    { outcome: "key made unlimited", status: 503 },
])(
    "releases a marked-up MCP hold after $outcome",
    async ({ outcome, status }) => {
        const mocks = createFetchMock({ tinybird: createMockTinybird() });
        await mocks.enable("tinybird");
        onTestFinished(teardownFetchMock);
        const db = drizzle(env.DB);
        const app = await createTestApiKey({
            type: "publishable",
            metadata: { earningsEnabled: true },
        });
        const budget = withByopMarkup(0.007, true);
        const { key, userId, id } = await createTestApiKey({
            user: { packBalance: 1 },
            pollenBudget: budget,
        });
        const caller = eq(apikey.id, id);
        await db.update(apikey).set({ byopClientKeyId: app.id }).where(caller);
        let remaining: number | null | undefined;
        let held: number | null | undefined;
        const fetch = async () => {
            remaining = await keyBudget(id);
            held = await walletHoldAmount(userId);
            if (outcome === "key deleted") {
                await db.delete(apikey).where(caller);
                return new Response(null, { status: 204 });
            }
            if (outcome === "key made unlimited") {
                await db
                    .update(apikey)
                    .set({ pollenBalance: null })
                    .where(caller);
                throw new HTTPException(503);
            }
            if (outcome === "rejected fetch") throw new HTTPException(503);
            return withMcpUsageHeaders(new Response("{}"), {
                tool: "web_search_exa",
                status: 503,
                cost: outcome === "invalid receipt" ? -1 : 0,
                adjustmentId: "exa.search.v1",
                adjustmentUnits: 0,
            });
        };
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            exaSearch(key),
            { ...env, EXA_MCP: { connect: env.EXA_MCP.connect, fetch } },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(remaining).toBe(0);
        expect(held).toBe(budget);
        expect(response.status).toBe(status);
        expect(await walletHoldAmount(userId)).toBeNull();
        expect((await getUserBalance(db, userId)).packBalance).toBe(1);
        if (outcome === "key deleted")
            expect(await keyBudget(id)).toBeUndefined();
        else if (outcome === "key made unlimited")
            expect(await keyBudget(id)).toBeNull();
        else expect(await keyBudget(id)).toBe(budget);
    },
);

test("fails with 502 and charges nothing when a receipt is malformed", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const response = await SELF.fetch("https://gen.pollinations.ai/mcp/exa", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            ...MCP_REQUEST,
            params: { name: "broken", arguments: {} },
        }),
    });

    // A receipt Gen can't bill fails the call and names the server, so the
    // server gets fixed instead of running unbilled.
    expect(response.status).toBe(502);
    const body = await response.json<{ error: { message: string } }>();
    expect(body.error.message).toBe(
        "Exa Search returned an invalid usage receipt, so this call was not charged.",
    );
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 0,
    });
    // The hold reserved before the call is released immediately.
    const holds = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM wallet_hold WHERE user_id = ?",
    )
        .bind(userId)
        .first<{ n: number }>();
    expect(holds?.n).toBe(0);
});

test("routes Composio with the authenticated user", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/composio",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "x-pollinations-user-id": "spoofed-user",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: userId }] },
    });
});

// Every server goes through the proxy's JSON inspection, so every server
// needs the same pre-parse cap, including an id the catalog does not know.
test.for([
    ...MCP_SERVERS.map(({ id }) => id),
    "unknown",
    "my/docs",
    "my%2Fdocs",
])(
    "rejects oversized streamed %s requests before parsing JSON",
    async (serverId) => {
        const { key } = await createTestApiKey();
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: new Blob([
                    new Uint8Array(MCP_MAX_BODY_BYTES + 1),
                ]).stream(),
            },
        );

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
            error: { code: "PAYLOAD_TOO_LARGE" },
        });
    },
);

// The proxy forwards request.body for every method except GET/HEAD
// (requestForMcp), so the body cap must cover those methods too — not only
// POST. Otherwise an oversized PUT/PATCH/DELETE is streamed to the backend
// unbounded.
test.for(["PUT", "PATCH", "DELETE"])(
    "rejects oversized streamed %s requests before forwarding",
    async (method) => {
        const { key } = await createTestApiKey();
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/composio",
            {
                method,
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: new Blob([
                    new Uint8Array(MCP_MAX_BODY_BYTES + 1),
                ]).stream(),
            },
        );

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
            error: { code: "PAYLOAD_TOO_LARGE" },
        });
    },
);

test("routes a small non-POST body through the cap unchanged", async () => {
    const { key } = await createTestApiKey({
        user: { tierBalance: 1 },
    });
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_sandboxes", arguments: {} },
    };
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/machines",
        {
            method: "PUT",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
        },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        pathname: "/",
        authorization: `Bearer ${key}`,
        cookie: null,
        payload,
    });
});

test("routes a streamed Computer call and bills the authenticated user", async () => {
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1, githubId: 583231, githubUsername: "octocat" },
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/computer",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "x-pollinations-user-id": "spoofed-user",
                "x-pollinations-user-github": "1+spoofed",
                "Content-Type": "application/json",
            },
            body: new Blob([JSON.stringify(MCP_REQUEST)]).stream(),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [
                { type: "text", text: `computer:${userId}:583231+octocat` },
            ],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.9998,
    });
});

test("an agent run uses Connectors as the agent, billed to the caller", async () => {
    const parent = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 1 },
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
        managedAgentId: "agent-listing-id",
        agentModelId: "community/owner/agent",
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/composio",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: {
                    name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                    arguments: { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }] },
                },
            }),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
        `${parent.userId}:agent:agent-listing-id`,
    );
    const balance = await getUserBalance(drizzle(env.DB), parent.userId);
    expect(balance.packBalance).toBeCloseTo(1 - 0.0002, 8);
});

test("prepaid keys and their agents cannot open any MCP server", async () => {
    const mocks = createFetchMock({ tinybird: createMockTinybird() });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const prepaid = await createTestApiKey({
        createdVia: "x402",
        user: { packBalance: 2 },
        pollenBudget: 2,
    });
    const run = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: prepaid.id,
        parentRequestId: crypto.randomUUID(),
        managedAgentId: "agent-listing-id",
        agentModelId: "community/owner/agent",
    });
    for (const key of [prepaid.key, run]) {
        for (const server of ["pollinations", "exa", "computer", "machines"]) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai/mcp/${server}`, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/list",
                    }),
                }),
                env,
                ctx,
            );
            expect(response.status, server).toBe(403);
            expect(await response.text(), server).toContain(
                PREPAID_KEY_REFUSAL,
            );
            await waitOnExecutionContext(ctx);
        }
    }
});

test("gives each agent listing its own Computer on the account, kept across runs and renames", async () => {
    const parent = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const computerFor = async (authorization: string) => {
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/computer",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${authorization}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(response.status).toBe(200);
        return response.text();
    };
    const runOf = (managedAgentId: string, agentModelId: string) =>
        signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: parent.id,
            parentRequestId: crypto.randomUUID(),
            managedAgentId,
            agentModelId,
        });

    const agentOne = await computerFor(
        await runOf("listing-one", "community/owner/agent"),
    );
    expect(agentOne).toContain(`computer:${parent.userId}:agent:listing-one:`);
    // Renamed: still the same listing, so the same Computer.
    expect(
        await computerFor(
            await runOf("listing-one", "community/owner/renamed"),
        ),
    ).toBe(agentOne);
    // Another listing that took the freed name gets its own.
    expect(
        await computerFor(await runOf("listing-two", "community/owner/agent")),
    ).not.toBe(agentOne);
    expect(await computerFor(parent.key)).not.toBe(agentOne);
});

// Each app a user signed in to gets its own connected accounts and Computer;
// the owner's keys and the polli CLI keep the owner's.
test("gives each signed-in app its own Connectors and Computer user", async () => {
    const userId = await createTestUser({ packBalance: 1 });
    const app = await createTestApiKey({
        type: "publishable",
        metadata: { redirectUris: ["https://app.example/callback"] },
    });
    const signIn = {
        requestedClientId: app.key,
        redirectUri: "https://app.example/callback",
        redirectOrigin: "https://app.example",
    };
    const mcpUser = async (
        serverId: string,
        opts: Parameters<typeof createTestApiKey>[0],
    ) => {
        const { key } = await createTestApiKey({ userId, ...opts });
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
            result: { content: [{ text: string }] };
        };
        return body.result.content[0].text;
    };
    const appUser = `${userId}:app:${app.id}`;

    expect(await mcpUser("composio", { createdVia: "api" })).toBe(userId);
    expect(
        await mcpUser("composio", {
            createdVia: "redirect-auth",
            metadata: signIn,
        }),
    ).toBe(appUser);
    expect(
        await mcpUser("computer", {
            createdVia: "redirect-auth",
            metadata: signIn,
        }),
    ).toContain(`computer:${appUser}:`);
    // A key a sign-in key created stays with its app, even if it was itself
    // created through another app's consent.
    expect(
        await mcpUser("composio", {
            createdVia: "redirect-auth",
            metadata: signIn,
            signInApp: "other-app",
        }),
    ).toBe(`${userId}:app:other-app`);
    // An app without an App Key is known by its redirect host.
    expect(
        await mcpUser("composio", {
            createdVia: "redirect-auth",
            metadata: { redirectOrigin: "https://plain.example" },
        }),
    ).toBe(`${userId}:app:plain.example`);
    expect(
        await mcpUser("composio", {
            createdVia: "redirect-auth",
            metadata: { deviceUserCode: "ABCD-EFGH" },
        }),
    ).toBe(`${userId}:app:@device`);
    // The polli CLI signs in for the owner.
    expect(
        await mcpUser("composio", {
            createdVia: "api",
            signInApp: "jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0",
        }),
    ).toBe(userId);
});

// The dashboard calls gen with its session token only for sandboxes.
test.for(["composio", "computer"])(
    "refuses a dashboard session on %s",
    async (serverId) => {
        const { userId } = await createTestApiKey({
            user: { packBalance: 1 },
        });
        const token = await signSessionToken(env, userId);
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );

        expect(response.status).toBe(401);
        expect(await response.text()).not.toContain(userId);
    },
);

test("refuses receipt-billed tool calls from an empty wallet but keeps initialization free", async () => {
    const { key } = await createTestApiKey();
    const callFfmpeg = (body: unknown) =>
        SELF.fetch("https://gen.pollinations.ai/mcp/ffmpeg", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });

    const refused = await callFfmpeg(MCP_REQUEST);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({
        error: { code: "INSUFFICIENT_BALANCE" },
    });
    const initialized = await callFfmpeg({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
    });
    expect(initialized.status).toBe(200);
});

test("Repo search and file reads work with an empty wallet and keep caller credentials private", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 0 },
    });
    // The Repo test stub answers 500 if any caller credential reaches it.
    const callRepo = (name: string, via: "bearer" | "header" | "query") => {
        return SELF.fetch(
            `https://gen.pollinations.ai/mcp/repo${via === "query" ? `?key=${key}` : ""}`,
            {
                method: "POST",
                headers: {
                    ...(via === "bearer" && { Authorization: `Bearer ${key}` }),
                    ...(via === "header" && { "X-API-Key": key }),
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    ...MCP_REQUEST,
                    params: { name, arguments: {} },
                }),
            },
        );
    };

    expect((await callRepo("read_file", "header")).status).toBe(200);
    expect((await callRepo("read_file", "query")).status).toBe(200);
    expect((await callRepo("search_code", "bearer")).status).toBe(200);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 0,
    });
});

test("records a Repo search's real cost while a funded wallet pays nothing", async () => {
    const tinybird = createMockTinybird();
    const mocks = createFetchMock({ tinybird });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 1, packBalance: 1 },
    });
    const ctx = createExecutionContext();
    // The Repo test stub reports 0, as the deployed Worker does; Gen takes
    // the cost from the registry rate.
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/repo", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: { name: "search_code", arguments: {} },
            }),
        }),
        env,
        ctx,
    );
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 1,
        packBalance: 1,
    });
    expect(tinybird.state.events).toEqual([
        expect.objectContaining({
            eventType: "mcp.call",
            modelUsed: "repo",
            totalCost: 0.00075,
            totalPrice: 0,
            isBilledUsage: false,
        }),
    ]);
});

test("reports the MCP server and status without receipt text on failed calls", async () => {
    const tinybird = createMockTinybird();
    const mocks = createFetchMock({ tinybird });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const { key } = await createTestApiKey();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/repo", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: { name: "read_file", arguments: {} },
            }),
        }),
        {
            ...env,
            REPO_MCP: {
                connect: env.REPO_MCP.connect,
                fetch: async () =>
                    withMcpUsageHeaders(new Response("{}"), {
                        status: 503,
                        tool: "private-marker",
                        error: "private-marker",
                        cost: 0,
                        adjustmentId: "repo.read_file.v1",
                        adjustmentUnits: 1,
                    }),
            },
        },
        ctx,
    );
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(tinybird.state.events[0]).toMatchObject({
        errorMessage: "MCP repo failed (503 SERVICE_UNAVAILABLE)",
        errorSource: "repo",
        isBilledUsage: false,
    });
    expect(JSON.stringify(tinybird.state.events)).not.toContain(
        "private-marker",
    );
});

test("bills a two-action Connectors call at today's price and records its estimated cost", async () => {
    const tinybird = createMockTinybird();
    const mocks = createFetchMock({ tinybird });
    await mocks.enable("tinybird");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 1 },
    });
    const ctx = createExecutionContext();
    // A two-action call; the Connectors test stub answers with the deployed
    // Worker's receipt for it.
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/composio", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: {
                    name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                    arguments: {
                        tools: [
                            { tool_slug: "GMAIL_SEND_EMAIL" },
                            { tool_slug: "SLACK_SEND_MESSAGE" },
                        ],
                    },
                },
            }),
        }),
        env,
        ctx,
    );
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(1 - 0.0004, 8);
    expect(tinybird.state.events).toEqual([
        expect.objectContaining({
            eventType: "mcp.call",
            modelUsed: "composio",
            isBilledUsage: true,
        }),
    ]);
    expect(tinybird.state.events[0].totalCost).toBeCloseTo(2 * 0.002, 8);
    expect(tinybird.state.events[0].totalPrice).toBeCloseTo(0.0004, 8);
    // Paid credit just before the charge, for quest sums.
    expect(tinybird.state.events[0].balances).toEqual({ "v1:meter:pack": 1 });
});

test("limits Repo searches per account across its keys, separately per account, and leaves file reads unlimited", async () => {
    const first = await createTestApiKey();
    const second = await createTestApiKey({ userId: first.userId });
    const other = await createTestApiKey();
    const call = (key: string, name: string) =>
        SELF.fetch("https://gen.pollinations.ai/mcp/repo", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                ...MCP_REQUEST,
                params: { name, arguments: {} },
            }),
        });

    // The test environment allows 3 searches per minute per account.
    expect((await call(first.key, "search_code")).status).toBe(200);
    expect((await call(first.key, "search_code")).status).toBe(200);
    expect((await call(second.key, "search_code")).status).toBe(200);
    // A second key on the same account shares the limit.
    const limited = await call(second.key, "search_code");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    // Another account has its own limit.
    expect((await call(other.key, "search_code")).status).toBe(200);
    expect((await call(first.key, "read_file")).status).toBe(200);
});

test("refuses receipt-billed tool calls from a key with no budget left", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 10, packBalance: 0 },
        pollenBudget: 0,
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
        error: { code: "KEY_BUDGET_EXHAUSTED" },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 10,
        packBalance: 0,
    });
});

test("refuses tool calls from a quest-only key without quest credit", async () => {
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 10 },
        questPollenOnly: true,
    });
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
        error: { code: "QUEST_POLLEN_ONLY" },
    });
    expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
        tierBalance: 0,
        packBalance: 10,
    });
});

test.for(["pollinations", "composio"])(
    "rejects JSON-RPC batch requests at the %s proxy",
    async (serverId) => {
        const { key } = await createTestApiKey();
        const response = await SELF.fetch(
            `https://gen.pollinations.ai/mcp/${serverId}`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify([MCP_REQUEST]),
            },
        );

        expect(response.status).toBe(400);
        expect(await response.text()).toContain(
            "MCP batch requests are not supported",
        );
    },
);

test("bills FFmpeg MCP usage when authorized with an ag_ run token", async () => {
    const parent = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const token = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent.id,
        parentRequestId: crypto.randomUUID(),
        managedAgentId: "agent-listing-id",
    });

    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/ffmpeg",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
            content: [{ type: "text", text: "ffmpeg proxied" }],
        },
    });
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        expect(response.headers.has(header)).toBe(false);
    }
    expect(await getUserBalance(drizzle(env.DB), parent.userId)).toEqual({
        tierBalance: 0,
        packBalance: 0.75,
    });
});

test.each([
    { count: 3, balance: 0.0006, status: 200 },
    { count: 3, balance: 0.00059999, status: 402 },
    { count: 50, balance: 0.01, status: 200 },
    { count: 50, balance: 0.00999999, status: 402 },
    { count: 51, balance: 0, status: 400 },
    { count: 51, balance: 1, status: 400 },
])(
    "Composio multi-execute with $count tools and $balance credits returns $status",
    async ({ count, balance, status }) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: balance },
        });
        const tools = Array.from({ length: count }, (_, i) => ({
            tool_slug: `ACTION_${i}`,
        }));
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/composio",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                        arguments: { tools },
                    },
                }),
            },
        );
        expect(response.status).toBe(status);
        if (status === 400) {
            expect(await response.text()).toContain("at most 50 tools");
        }
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: status === 200 ? 0 : balance,
            packBalance: 0,
        });
    },
);

// A user's MCP server on the public internet: it answers tools/call and
// records what reached it.
function mockUserMcpServer(
    respond: (request: Request) => Response | undefined = () => undefined,
) {
    const state = { requests: [] as ReturnType<Request["clone"]>[] };
    const handler = async (request: Request) => {
        state.requests.push(request.clone());
        return (
            respond(request) ??
            Response.json(
                {
                    jsonrpc: "2.0",
                    id: 1,
                    result: { content: [{ type: "text", text: "from user" }] },
                },
                { headers: { "mcp-session-id": "s1", "set-cookie": "a=b" } },
            )
        );
    };
    return {
        state,
        handlerMap: {
            "mcp.example.com": handler,
            "elsewhere.example.com": handler,
        },
        reset: () => {
            state.requests = [];
        },
    };
}

async function saveMyMcpServer(userId: string, url: string) {
    await drizzle(env.DB)
        .insert(myMcpServer)
        .values({
            userId,
            name: "docs",
            url,
            headerName: "Authorization",
            headerValueCiphertext: await encryptSecret(
                "Bearer user-server-token",
                env.BETTER_AUTH_SECRET,
            ),
            createdAt: new Date(),
        });
}

test("forwards a saved MCP server's tool call with its saved header and bills the Connectors price", async () => {
    const tinybird = createMockTinybird();
    const server = mockUserMcpServer();
    const mocks = createFetchMock({ tinybird, server });
    await mocks.enable("tinybird", "server");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    await saveMyMcpServer(userId, "https://mcp.example.com/mcp");
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp/my/docs", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                Cookie: "session=private",
                "Content-Type": "application/json",
                "mcp-session-id": "s1",
            },
            body: JSON.stringify(MCP_REQUEST),
        }),
        env,
        ctx,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
        result: { content: [{ text: "from user" }] },
    });
    expect(response.headers.get("mcp-session-id")).toBe("s1");
    expect(response.headers.has("set-cookie")).toBe(false);
    await waitOnExecutionContext(ctx);
    const [upstream] = server.state.requests;
    expect(upstream.url).toBe("https://mcp.example.com/mcp");
    expect(upstream.headers.get("authorization")).toBe(
        "Bearer user-server-token",
    );
    expect(upstream.headers.get("mcp-session-id")).toBe("s1");
    expect(upstream.headers.has("cookie")).toBe(false);
    expect(await upstream.json()).toEqual(MCP_REQUEST);
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(1 - 0.0002, 8);
    expect(tinybird.state.events).toEqual([
        expect.objectContaining({
            eventType: "mcp.call",
            modelUsed: "my",
            modelProviderUsed: "user",
            isBilledUsage: true,
        }),
    ]);

    const missing = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/my/other",
        {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: JSON.stringify(MCP_REQUEST),
        },
    );
    expect(missing.status).toBe(404);
});

test("lets the owner's agents use a saved MCP server and refuses other people's agents", async () => {
    const server = mockUserMcpServer();
    const mocks = createFetchMock({ server });
    await mocks.enable("server");
    onTestFinished(teardownFetchMock);
    const parent = await createTestApiKey({
        user: { packBalance: 1, githubId: 583231, githubUsername: "Octocat" },
    });
    await saveMyMcpServer(parent.userId, "https://mcp.example.com/mcp");
    const callAs = async (agentModelId: string) => {
        const token = await signAgentRunToken({
            secret: env.BETTER_AUTH_SECRET,
            parentApiKeyId: parent.id,
            parentRequestId: crypto.randomUUID(),
            managedAgentId: "agent",
            agentModelId,
        });
        // Code agents encode the slash in the server name.
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/my%2Fdocs",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(MCP_REQUEST),
            },
        );
        await response.body?.cancel();
        return response.status;
    };

    expect(await callAs("community/octocat/helper")).toBe(200);
    expect(await callAs("community/octocat-fan/helper")).toBe(403);
    expect(server.state.requests).toHaveLength(1);
});

test("refuses keys given to apps and unreadable messages, and bills a nameless tool call", async () => {
    const server = mockUserMcpServer();
    const mocks = createFetchMock({ server });
    await mocks.enable("server");
    onTestFinished(teardownFetchMock);
    const owner = await createTestApiKey({ user: { packBalance: 1 } });
    await saveMyMcpServer(owner.userId, "https://mcp.example.com/mcp");
    const appKey = await createTestApiKey({
        userId: owner.userId,
        metadata: { redirectOrigin: "https://app.example.com" },
    });
    const call = async (key: string, body: string) => {
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/my/docs",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body,
            },
        );
        await response.body?.cancel();
        return response.status;
    };

    expect(await call(appKey.key, JSON.stringify(MCP_REQUEST))).toBe(403);
    expect(await call(owner.key, "{not json")).toBe(400);
    expect(server.state.requests).toHaveLength(0);
    expect(
        await call(
            owner.key,
            JSON.stringify({
                ...MCP_REQUEST,
                params: { name: null, arguments: {} },
            }),
        ),
    ).toBe(200);
    const balance = await getUserBalance(drizzle(env.DB), owner.userId);
    expect(balance.packBalance).toBeCloseTo(1 - 0.0002, 8);
});

test("does not bill a saved MCP server's 202 acknowledgement", async () => {
    const server = mockUserMcpServer(() => new Response(null, { status: 202 }));
    const mocks = createFetchMock({ server });
    await mocks.enable("server");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    await saveMyMcpServer(userId, "https://mcp.example.com/mcp");

    const response = await SELF.fetch(
        "https://gen.pollinations.ai/mcp/my/docs",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        },
    );

    expect(response.status).toBe(202);
    expect(await getUserBalance(drizzle(env.DB), userId)).toMatchObject({
        packBalance: 1,
    });
});

test("follows a saved MCP server's redirects only on its own origin", async () => {
    const server = mockUserMcpServer((request) => {
        const { host, pathname } = new URL(request.url);
        if (host !== "mcp.example.com") return undefined;
        if (pathname === "/mcp") {
            return new Response(null, {
                status: 307,
                headers: { location: "/mcp/" },
            });
        }
        if (pathname === "/away") {
            return new Response(null, {
                status: 308,
                headers: { location: "https://elsewhere.example.com/mcp" },
            });
        }
        return undefined;
    });
    const mocks = createFetchMock({ server });
    await mocks.enable("server");
    onTestFinished(teardownFetchMock);
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
    });
    const call = () =>
        SELF.fetch("https://gen.pollinations.ai/mcp/my/docs", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(MCP_REQUEST),
        });

    await saveMyMcpServer(userId, "https://mcp.example.com/mcp");
    const followed = await call();
    expect(followed.status).toBe(200);
    expect(server.state.requests.map(({ url }) => url)).toEqual([
        "https://mcp.example.com/mcp",
        "https://mcp.example.com/mcp/",
    ]);

    await drizzle(env.DB)
        .update(myMcpServer)
        .set({ url: "https://mcp.example.com/away" });
    server.reset();
    const refused = await call();
    expect(refused.status).toBe(502);
    expect(await refused.text()).toContain(
        "redirects to https://elsewhere.example.com",
    );
    expect(server.state.requests.map(({ url }) => url)).toEqual([
        "https://mcp.example.com/away",
    ]);
    expect(await getUserBalance(drizzle(env.DB), userId)).toMatchObject({
        packBalance: 1 - 0.0002,
    });
});

test.each([
    { urls: 0, balance: 0.007, status: 200 },
    { urls: 0, balance: 0.00699999, status: 402 },
    { urls: 9, balance: 0.009, status: 200 },
    { urls: 9, balance: 0.00899999, status: 402 },
    { urls: 20, balance: 0.02, status: 200 },
    { urls: 21, balance: 1, status: 400 },
])(
    "Exa with $urls fetched URLs (0 = search) and $balance credits returns $status",
    async ({ urls, balance, status }) => {
        const { key, userId } = await createTestApiKey({
            user: { tierBalance: balance },
        });
        const params = urls
            ? {
                  name: "web_fetch_exa",
                  arguments: {
                      urls: Array.from(
                          { length: urls },
                          (_, i) => `https://example.com/${i}`,
                      ),
                  },
              }
            : { name: "web_search_exa", arguments: { query: "pollinations" } };
        const response = await SELF.fetch(
            "https://gen.pollinations.ai/mcp/exa",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ ...MCP_REQUEST, params }),
            },
        );
        expect(response.status).toBe(status);
        if (status === 400) {
            expect(await response.text()).toContain("at most 20 urls");
        }
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual({
            tierBalance: status === 200 ? 0 : balance,
            packBalance: 0,
        });
    },
);

test.for([
    ["read_file", "repo.read_file"],
    ["web_search_exa", "repo"],
    ["constructor", "repo"],
    ["private-marker", "repo"],
])(
    "only attributes a failed Repo receipt to its own registered tools (%s)",
    async ([tool, source]) => {
        const tinybird = createMockTinybird();
        const mocks = createFetchMock({ tinybird });
        await mocks.enable("tinybird");
        onTestFinished(teardownFetchMock);
        const { key } = await createTestApiKey();
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/mcp/repo", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    ...MCP_REQUEST,
                    params: { name: "read_file", arguments: {} },
                }),
            }),
            {
                ...env,
                REPO_MCP: {
                    connect: env.REPO_MCP.connect,
                    fetch: async () =>
                        withMcpUsageHeaders(new Response("{}"), {
                            status: 503,
                            tool,
                            error: "private-marker",
                            cost: 0,
                            adjustmentId: "repo.read_file.v1",
                            adjustmentUnits: 1,
                        }),
                },
            },
            ctx,
        );
        expect(response.status).toBe(200);
        await waitOnExecutionContext(ctx);
        expect(tinybird.state.events[0]).toMatchObject({
            errorSource: source,
            errorMessage: "MCP repo failed (503 SERVICE_UNAVAILABLE)",
            isBilledUsage: false,
        });
        expect(JSON.stringify(tinybird.state.events)).not.toContain(
            "private-marker",
        );
    },
);
