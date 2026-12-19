import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { defaultKeyHasher } from "@better-auth/api-key";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { authenticateApiKeyRequest } from "@shared/auth/api-key.ts";
import * as schema from "@shared/db/better-auth.ts";
import { STAGING_WORKERS } from "@shared/public-urls.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, vi } from "vitest";
import worker from "../src/index.ts";
import { createApiKeyViaApi, test } from "./fixtures.ts";

const endpoint = "/api/account/key";

/** Authenticates a raw key and waits for the background writes it starts. */
async function authenticateKey(key: string, rememberValid = false) {
    const pending: Promise<unknown>[] = [];
    try {
        return await authenticateApiKeyRequest({
            rememberValid,
            request: new Request("http://localhost", {
                headers: { Authorization: `Bearer ${key}` },
            }),
            env,
            ctx: { waitUntil: (promise) => void pending.push(promise) },
        });
    } finally {
        await Promise.all(pending);
    }
}

function updateKey(
    id: string,
    values: Partial<typeof schema.apikey.$inferInsert>,
) {
    return drizzle(env.DB)
        .update(schema.apikey)
        .set(values)
        .where(eq(schema.apikey.id, id))
        .run();
}

async function lastRequest(id: string) {
    const row = await drizzle(env.DB)
        .select({ lastRequest: schema.apikey.lastRequest })
        .from(schema.apikey)
        .where(eq(schema.apikey.id, id))
        .get();
    return row?.lastRequest ?? null;
}

test("API key auth writes last used at most every 5 minutes", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { id, key } = await createApiKeyViaApi(accountToken, {
        name: "last-used",
    });

    await updateKey(id, { lastRequest: null });
    expect(await authenticateKey(key)).toBeTruthy();
    expect(await lastRequest(id)).toBeInstanceOf(Date);

    await updateKey(id, { lastRequest: new Date(Date.now() - 60_000) });
    const recent = await lastRequest(id);
    await authenticateKey(key);
    expect(await lastRequest(id)).toEqual(recent);

    const stale = new Date(Date.now() - 10 * 60_000);
    await updateKey(id, { lastRequest: stale });
    await authenticateKey(key);
    expect((await lastRequest(id))?.getTime()).toBeGreaterThan(
        stale.getTime() + 5 * 60_000,
    );
});

test("API key auth keeps rejecting a refused key from the cache", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { id, key } = await createApiKeyViaApi(accountToken, {
        name: "refused",
    });

    await updateKey(id, { enabled: false });
    expect(await authenticateKey(key)).toBeNull();

    // The refusal is remembered for 5 minutes instead of asking D1 again.
    await updateKey(id, { enabled: true });
    expect(await authenticateKey(key)).toBeNull();
});

test("an address that keeps sending made-up keys is refused before D1", async () => {
    const guess = (key: string) =>
        authenticateApiKeyRequest({
            request: new Request("https://enter.test/", {
                headers: {
                    Authorization: `Bearer ${key}`,
                    "CF-Connecting-IP": "192.0.2.77",
                },
            }),
            env: {
                ...env,
                INVALID_KEY_RATE_LIMITER: {
                    limit: async () => ({ success: false }),
                },
            },
        });
    expect(await guess("sk_made_up_one")).toBeNull();

    const prepare = vi.spyOn(env.DB, "prepare");
    try {
        await expect(guess("sk_made_up_two")).rejects.toMatchObject({
            status: 429,
        });
        expect(prepare).not.toHaveBeenCalled();
    } finally {
        prepare.mockRestore();
    }
});

test("one Worker sending made-up keys does not block other Workers on Cloudflare's shared address", async () => {
    const pending: Promise<unknown>[] = [];
    const guess = (worker: string, key: string) =>
        authenticateApiKeyRequest({
            ctx: { waitUntil: (promise) => void pending.push(promise) },
            request: new Request("https://enter.test/", {
                headers: {
                    Authorization: `Bearer ${key}`,
                    "CF-Connecting-IP": "2a06:98c0:3600::103",
                    "CF-Worker": worker,
                },
            }),
            env: {
                ...env,
                INVALID_KEY_RATE_LIMITER: {
                    limit: async ({ key }: { key: string }) => ({
                        success: !key.includes("flood.example"),
                    }),
                },
            },
        });
    expect(await guess("flood.example", "sk_made_up_three")).toBeNull();
    await Promise.all(pending);
    await expect(
        guess("flood.example", "sk_made_up_four"),
    ).rejects.toMatchObject({ status: 429 });
    expect(await guess("other.example", "sk_made_up_five")).toBeNull();
});

test("a remembered key repeats without D1, and only where it is asked for", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { id, key } = await createApiKeyViaApi(accountToken, {
        name: "remembered",
    });
    await updateKey(id, { lastRequest: null });
    const live = await authenticateKey(key, true);
    expect(live?.user?.createdAt).toBeInstanceOf(Date);

    const prepare = vi.spyOn(env.DB, "prepare");
    try {
        expect(await authenticateKey(key, true)).toEqual(live);
        expect(prepare).not.toHaveBeenCalled();
    } finally {
        prepare.mockRestore();
    }

    // A lookup that does not ask for the memory sees a revocation at once.
    await updateKey(id, { enabled: false });
    expect(await authenticateKey(key)).toBeNull();
});

test("account reads share a key lookup, and a revoked key cannot write", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { id, key } = await createApiKeyViaApi(accountToken, {
        name: "cached-reads",
    });
    const call = (method: string, path: string) =>
        SELF.fetch(`http://localhost:3000/api/account${path}`, {
            method,
            headers: { Authorization: `Bearer ${key}` },
        });
    const prepare = vi.spyOn(env.DB, "prepare");
    const keyLookups = () =>
        prepare.mock.calls.filter(([sql]) => sql.includes("byop_client_key"))
            .length;
    try {
        expect((await call("GET", "/profile")).status).toBe(200);
        expect((await call("GET", "/profile")).status).toBe(200);
        expect(keyLookups()).toBe(1);
    } finally {
        prepare.mockRestore();
    }

    // Within the 10 seconds the reads may still pass; nothing else does.
    await updateKey(id, { enabled: false });
    expect((await call("POST", "/quests/check")).status).toBe(401);
    expect((await call("GET", "/key")).status).toBe(401);
});

test("staging rechecks the invitation on every generation key lookup", async ({
    apiKey,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const owner = await authenticateKey(apiKey);
    const email = owner?.user.email;
    if (!email) throw new Error("Missing fixture email");
    for (const [invite, status] of [
        [email, 200],
        ["", 403],
    ] as const) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(new URL(endpoint, STAGING_WORKERS.enter), {
                headers: { Authorization: `Bearer ${apiKey}` },
            }),
            {
                ...env,
                ENVIRONMENT: "staging",
                BETTER_AUTH_URL: STAGING_WORKERS.enter,
                STAGING_ALLOWED_GITHUB_IDS: "",
                STAGING_ALLOWED_EMAILS: invite,
            },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(status);
    }
});

test("the key lookup budget only reports what it would refuse", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, { name: "budget" });
    const outcomes: string[] = [];
    const lookup = (raw: string, success: boolean) =>
        authenticateApiKeyRequest({
            onKeyLookupOverBudget: (outcome) => outcomes.push(outcome),
            request: new Request("http://localhost", {
                headers: { Authorization: `Bearer ${raw}` },
            }),
            env: {
                ...env,
                KEY_LOOKUP_BUDGET: { limit: async () => ({ success }) },
            },
        });

    expect(await lookup(key, true)).toBeTruthy();
    expect(outcomes).toEqual([]);
    expect(await lookup(key, false)).toBeTruthy();
    expect(await lookup("sk_budget_made_up", false)).toBeNull();
    const prepare = vi.spyOn(env.DB, "prepare").mockImplementation(() => {
        throw new Error("D1 unavailable");
    });
    try {
        await expect(lookup("sk_budget_other", false)).rejects.toThrow(
            "D1 unavailable",
        );
    } finally {
        prepare.mockRestore();
    }
    expect(outcomes).toEqual(["valid", "rejected", "error"]);
});

test("the key lookup retries once when D1's queue refuses it", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, {
        name: "overloaded",
    });
    const refuse = (message: string) => () => {
        throw new Error(`D1_ERROR: D1 DB is overloaded. ${message}`);
    };
    const queued = refuse("Requests queued for too long.");
    vi.spyOn(Math, "random").mockReturnValue(0);

    const prepare = vi.spyOn(env.DB, "prepare");
    try {
        prepare.mockImplementationOnce(queued);
        expect((await authenticateKey(key))?.apiKey).toBeTruthy();

        prepare.mockClear();
        prepare.mockImplementation(queued);
        await expect(authenticateKey(`${key}x`)).rejects.toThrow(/overloaded/);
        expect(prepare).toHaveBeenCalledTimes(2);

        // Over its CPU and memory budget, D1 gets no second query.
        prepare.mockClear();
        prepare.mockImplementation(
            refuse("Too many resources consumed within a 10 second window"),
        );
        await expect(authenticateKey(`${key}y`)).rejects.toThrow(/resources/);
        expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
        vi.restoreAllMocks();
    }
});

test("a failing lookup budget does not stop a valid key", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, { name: "broken" });
    const result = await authenticateApiKeyRequest({
        request: new Request("http://localhost", {
            headers: { Authorization: `Bearer ${key}` },
        }),
        env: {
            ...env,
            KEY_LOOKUP_BUDGET: {
                limit: () => {
                    throw new Error("binding unavailable");
                },
            },
        },
    });
    expect(result?.apiKey).toBeTruthy();
});

test("mounted account routes look the key up once and keep their permissions", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const agents = (key: string) =>
        SELF.fetch("http://localhost:3000/api/account/agents", {
            headers: { Authorization: `Bearer ${key}` },
        });
    const allowed = await createApiKeyViaApi(accountToken, {
        name: "agents-reader",
        accountPermissions: ["keys"],
    });
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
        expect((await agents(allowed.key)).status).toBe(200);
        const keyLookups = prepare.mock.calls.filter(([sql]) =>
            sql.includes("byop_client_key"),
        );
        expect(keyLookups).toHaveLength(1);
    } finally {
        prepare.mockRestore();
    }
    const refused = await createApiKeyViaApi(accountToken, {
        name: "agents-no-permission",
    });
    expect((await agents(refused.key)).status).toBe(403);
});

test("API key auth remembers a ban without caching beyond its expiry", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, { name: "banned" });
    const userId = (await authenticateKey(key))?.user?.id;
    if (!userId) throw new Error("Test key has no owner");
    const owner = drizzle(env.DB).update(schema.user);
    await owner
        .set({
            banned: true,
            banReason: "Test ban",
            banExpires: new Date(Date.now() + 20_000),
        })
        .where(eq(schema.user.id, userId))
        .run();

    const denial = {
        name: "BannedAccountError",
        message: "Account banned: Test ban",
    };
    await expect(authenticateKey(key)).rejects.toMatchObject(denial);
    const cache = await caches.open("invalid-api-keys");
    const hash = await defaultKeyHasher(key);
    const cached = await cache.match(
        `http://localhost/__invalid-api-key/${hash}`,
    );
    expect(await cached?.text()).toBe(denial.message);
    const seconds = Number(cached?.headers.get("Cache-Control")?.split("=")[1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThan(20);

    await owner.set({ banned: false }).where(eq(schema.user.id, userId)).run();
    await expect(authenticateKey(key)).rejects.toMatchObject(denial);
});

test("GET /api/account/key - returns 401 without API key", async () => {
    const response = await SELF.fetch(`http://localhost:3000${endpoint}`);
    expect(response.status).toBe(401);
    const text = await response.text();
    // Just check that we get a 401 - error structure may vary
    expect(text).toBeTruthy();
});

test("GET /api/account/key - returns 401 with invalid API key", async () => {
    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: "Bearer invalid_key_12345",
        },
    });
    expect(response.status).toBe(401);
    const text = await response.text();
    // Just check that we get a 401 - error structure may vary
    expect(text).toBeTruthy();
});

test("GET /api/account/key - returns key status for secret key", {
    timeout: 30000,
}, async ({ apiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${apiKey}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(typeof data.id).toBe("string");
    expect(data.id.length).toBeGreaterThan(0);
    expect(data.id).not.toBe(apiKey);
    expect(data.valid).toBe(true);
    expect(data.type).toBe("secret");
    expect(data.name).toBeTruthy();
    expect(data).toHaveProperty("expiresAt");
    expect(data).toHaveProperty("expiresIn");
    expect(data).toHaveProperty("permissions");
    expect(data).toHaveProperty("pollenBudget");
});

test("GET /api/account/key - agent run token has no account permissions", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, {
        name: "agent-parent",
        accountPermissions: ["usage", "keys"],
    });
    const parent = await authenticateApiKeyRequest({
        request: new Request("http://localhost", {
            headers: { Authorization: `Bearer ${key}` },
        }),
        env,
    });
    expect(parent?.user?.id).toBeTruthy();

    const runToken = await signAgentRunToken({
        secret: env.BETTER_AUTH_SECRET,
        parentApiKeyId: parent?.apiKey.id as string,
        parentRequestId: crypto.randomUUID(),
        managedAgentId: "agent-listing-id",
    });
    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: { Authorization: `Bearer ${runToken}` },
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toMatchObject({
        valid: true,
        type: "secret",
        userId: parent?.user?.id,
        byopApp: null,
    });
    expect(data.permissions.account).toBeNull();

    const createResponse = await SELF.fetch(
        "http://localhost:3000/api/account/keys",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${runToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "agent-created-key" }),
        },
    );
    expect(createResponse.status).toBe(403);
    // No grant link: granting it to the parent key wouldn't let the agent in.
    const refusal = await createResponse.json();
    expect(refusal.error).toMatchObject({
        message: "Agent runs can't use 'account:keys'.",
    });
    expect(refusal.error).not.toHaveProperty("fixUrl");
});

test("GET /api/account/key - refuses a publishable key", {
    timeout: 30000,
}, async ({ pubApiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${pubApiKey}`,
        },
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("only identify your app");
});

test("GET /api/account/key - refuses an App Key in the old plln_pk_ format", {
    timeout: 30000,
}, async ({ pubApiKey, mocks }) => {
    await mocks.enable("tinybird");
    const legacyKey = `plln_${pubApiKey}`;
    const row = await drizzle(env.DB)
        .select({ id: schema.apikey.id })
        .from(schema.apikey)
        .where(eq(schema.apikey.key, await defaultKeyHasher(pubApiKey)))
        .get();
    await updateKey(row?.id ?? "", {
        key: await defaultKeyHasher(legacyKey),
        prefix: "plln_pk",
    });

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${legacyKey}`,
        },
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("only identify your app");
});

test("GET /api/account/key - shows permissions for restricted key", {
    timeout: 30000,
}, async ({ restrictedApiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${restrictedApiKey}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.permissions).toBeDefined();
    expect(data.permissions.models).toEqual(["text", "image"]);
});

test("GET /api/account/key - shows pollenBudget for budgeted key", {
    timeout: 30000,
}, async ({ budgetedApiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${budgetedApiKey.key}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.pollenBudget).toBeDefined();
    expect(typeof data.pollenBudget).toBe("number");
    expect(data.pollenBudget).toBe(100); // Initial budget from fixture
});

test("GET /api/account/key - returns byopApp null for non-BYOP key", {
    timeout: 30000,
}, async ({ apiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${apiKey}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.byopApp).toBeNull();
});

test("GET /api/account/key - one sign-in app for app, keyless and child keys", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const signInAppOf = async (key: string) => {
        const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
            headers: { Authorization: `Bearer ${key}` },
        });
        expect(response.status).toBe(200);
        return ((await response.json()) as { signInApp: string | null })
            .signInApp;
    };

    const owner = await createApiKeyViaApi(accountToken, { name: "owner" });
    expect(await signInAppOf(owner.key)).toBeNull();

    // A sign-in without an App Key acts for its web host.
    const keyless = await createApiKeyViaApi(accountToken, { name: "keyless" });
    await updateKey(keyless.id, {
        metadata: JSON.stringify({
            createdVia: "redirect-auth",
            redirectOrigin: "https://keyless.example",
        }),
    });
    expect(await signInAppOf(keyless.key)).toBe("keyless.example");

    // An app's sign-in key, and a key it creates, act for that app and are
    // banned with the app's developer.
    const app = await createApiKeyViaApi(accountToken, {
        name: "app",
        type: "publishable",
    });
    const signIn = await createApiKeyViaApi(accountToken, {
        name: "app-sign-in",
        accountPermissions: ["keys"],
    });
    await updateKey(signIn.id, { byopClientKeyId: app.id });
    const childResponse = await SELF.fetch(
        "http://localhost:3000/api/account/keys",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${signIn.key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "app-child" }),
        },
    );
    expect(childResponse.status).toBe(200);
    const child = (await childResponse.json()) as { key: string };
    expect(await signInAppOf(signIn.key)).toBe(app.id);
    expect(await signInAppOf(child.key)).toBe(app.id);

    const db = drizzle(env.DB);
    await db.insert(schema.user).values({
        id: "app-developer",
        name: "Developer",
        email: "developer@example.test",
        banned: true,
        banReason: "Test ban",
    });
    const banned = { name: "BannedAccountError" };
    // A key billed to another app is also refused with that app.
    const other = await createApiKeyViaApi(accountToken, {
        name: "other-app",
        type: "publishable",
    });
    await updateKey(other.id, { referenceId: "app-developer" });
    const billedElsewhere = await createApiKeyViaApi(accountToken, {
        name: "billed-elsewhere",
    });
    await updateKey(billedElsewhere.id, {
        byopClientKeyId: other.id,
        metadata: JSON.stringify({ signInApp: app.id }),
    });
    await expect(authenticateKey(billedElsewhere.key)).rejects.toMatchObject(
        banned,
    );
    expect(await signInAppOf(child.key)).toBe(app.id);

    await updateKey(app.id, { referenceId: "app-developer" });
    await expect(authenticateKey(child.key)).rejects.toMatchObject(banned);
    // Unparsable metadata still falls back to the key's App Key.
    await updateKey(signIn.id, { metadata: "not json" });
    await expect(authenticateKey(signIn.key)).rejects.toMatchObject(banned);
    expect(await signInAppOf(owner.key)).toBeNull();
});

test("GET /api/account/key - works with query parameter", {
    timeout: 30000,
}, async ({ apiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(
        `http://localhost:3000${endpoint}?key=${apiKey}`,
    );
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.valid).toBe(true);
});

test("GET /api/account/key - calculates expiresIn correctly", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");
    const { key } = await createApiKeyViaApi(accountToken, {
        name: "expiring-key",
        expiresIn: 3600,
    });

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${key}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(typeof data.expiresAt).toBe("string");
    const expectedExpiresIn = Math.floor(
        (Date.parse(data.expiresAt) - Date.now()) / 1000,
    );
    expect(expectedExpiresIn).toBeGreaterThan(0);
    expect(Math.abs(data.expiresIn - expectedExpiresIn)).toBeLessThanOrEqual(1);
});

test("GET /api/account/key - returns null for keys without expiry", {
    timeout: 30000,
}, async ({ apiKey, mocks }) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(`http://localhost:3000${endpoint}`, {
        headers: {
            Authorization: `Bearer ${apiKey}`,
        },
    });
    expect(response.status).toBe(200);

    const data = await response.json();
    // Most test keys don't have expiry set
    if (!data.expiresAt) {
        expect(data.expiresAt).toBeNull();
        expect(data.expiresIn).toBeNull();
    }
});

test("POST /api/account/keys rejects invalid account permissions", {
    timeout: 30000,
}, async ({ accountToken, mocks }) => {
    await mocks.enable("tinybird");

    // Invalid permission should be rejected with 400
    const invalid = await SELF.fetch("http://localhost:3000/api/account/keys", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        },
        body: JSON.stringify({
            name: "invalid-perm-key",
            accountPermissions: ["not_a_real_permission"],
        }),
    });
    expect(invalid.status).toBe(400);

    // Valid permissions should still be accepted
    const valid = await SELF.fetch("http://localhost:3000/api/account/keys", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accountToken}`,
        },
        body: JSON.stringify({
            name: "valid-perm-key",
            accountPermissions: ["usage", "keys"],
        }),
    });
    expect(valid.status).toBe(200);
    const validBody = await valid.json();
    expect(validBody.permissions.account).toEqual(["usage", "keys"]);
});
