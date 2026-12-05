import { env, SELF } from "cloudflare:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import type { Logger } from "@logtape/logtape";
import { getLogger } from "@logtape/logtape";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { ensureConfigured } from "@shared/logger.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { createAuthClient } from "better-auth/client";
import { adminClient } from "better-auth/client/plugins";
import { drizzle } from "drizzle-orm/d1";
import { test as base, expect } from "vitest";
import { createMockDiscord } from "./mocks/discord.ts";
import { createMockGithub } from "./mocks/github.ts";
import { createMockGoogle } from "./mocks/google.ts";
import { createMockStripe } from "./mocks/stripe.ts";

export async function confirmDashboardAccount(
    authorization: Response,
    enterCookie: string,
) {
    const enterOrigin = "http://localhost:3000";
    expect(authorization.status).toBe(302);
    const signIn = new URL(
        authorization.headers.get("Location") || "",
        enterOrigin,
    );
    expect(signIn.pathname).toBe("/app/sign-in");
    expect(signIn.searchParams.has("code")).toBe(false);
    const confirmed = await SELF.fetch(
        `${enterOrigin}/api/auth/oauth2/continue`,
        {
            method: "POST",
            headers: {
                Cookie: enterCookie,
                Origin: enterOrigin,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                selected: true,
                oauth_query: signIn.searchParams.toString(),
            }),
        },
    );
    expect(confirmed.status).toBe(200);
    const result = (await confirmed.json()) as {
        redirect: boolean;
        url: string;
    };
    expect(result.redirect).toBe(true);
    return new URL(result.url);
}

const createAuthClientInstance = () =>
    createAuthClient({
        baseURL: "http://localhost:3000",
        basePath: "/api/auth",
        plugins: [adminClient()],
        fetchOptions: {
            customFetchImpl: (input, init) => SELF.fetch(input, init),
        },
    });

const createMocks = () => ({
    tinybird: createMockTinybird(),
    discord: createMockDiscord(),
    github: createMockGithub(),
    google: createMockGoogle(),
    stripe: createMockStripe(),
});

type Mocks = ReturnType<typeof createMocks>;

type Fixtures = {
    log: Logger;
    mocks: ReturnType<typeof createFetchMock<Mocks>>;
    auth: ReturnType<typeof createAuthClientInstance>;
    sessionToken: string;
    /** Dashboard session token for the account API, minted from the session cookie */
    accountToken: string;
    apiKey: string;
    /** API key for a user with pack balance (can use paidOnly models) */
    paidApiKey: string;
    pubApiKey: string;
    /** API key restricted to only ["openai/gpt-5-nano", "black-forest-labs/flux.1-schnell"] models */
    restrictedApiKey: string;
    /** API key with zero pollen budget (should be rejected with 402) */
    exhaustedBudgetApiKey: string;
    /** API key with 100 pollen budget for testing decrement */
    budgetedApiKey: { key: string; id: string };
};

type SignupData = {
    url: string;
};

// Each test owns its D1 database. Advance just the key-creation cooldown
// between setup requests that represent separate user actions.
export async function expireKeyCreationCooldown() {
    await env.DB.prepare(
        "UPDATE account_action_cooldown SET next_at = 0 WHERE action = 'key-create'",
    ).run();
}

/**
 * Creates an API key through the real POST /api/account/keys endpoint
 * (same flow as production) and returns the created key record.
 */
export const createApiKeyViaApi = async (
    accountToken: string,
    options: {
        name: string;
        type?: "secret" | "publishable";
        allowedModels?: string[];
        pollenBudget?: number | null;
        accountPermissions?: string[];
        questPollenOnly?: boolean;
    },
) => {
    await expireKeyCreationCooldown();
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/keys",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify(options),
        },
    );
    if (!response.ok) {
        throw new Error(`Failed to create API key: ${await response.text()}`);
    }
    const key = (await response.json()) as { id: string; key: string };
    await expireKeyCreationCooldown();
    return key;
};

/** Mints the dashboard's short-lived account API token from a session cookie. */
export const mintAccountToken = async (sessionToken: string) => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/session-token",
        {
            method: "POST",
            headers: { Cookie: `better-auth.session_token=${sessionToken}` },
        },
    );
    if (!response.ok) {
        throw new Error(`Failed to mint session token: ${response.status}`);
    }
    return ((await response.json()) as { token: string }).token;
};

/**
 * Signs in through the real GitHub OAuth flow (needs the github mock) and
 * returns the session token. `extraCookie` is sent with the OAuth callback.
 */
export const signInWithGithub = async (extraCookie?: string) => {
    const signupUrl = new URL("http://localhost:3000/api/auth/sign-in/social");

    const signupResponse = await SELF.fetch(signupUrl.toString(), {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            provider: "github",
        }),
    });

    expect(signupResponse.status).toBe(200);
    const signupData = (await signupResponse.json()) as SignupData;

    const signupCookies = signupResponse.headers.get("Set-Cookie");
    if (!signupCookies) throw new Error("Set-Cookie header is missing");

    const forwardUrl = new URL(signupData.url);
    const state = forwardUrl.searchParams.get("state");
    if (!state) throw new Error("State param is missing");

    // complete OAuth callback
    const callbackUrl = new URL(
        "http://localhost:3000/api/auth/callback/github",
    );
    callbackUrl.searchParams.set("code", "test-code");
    callbackUrl.searchParams.set("state", state);

    const callbackResponse = await SELF.fetch(callbackUrl.toString(), {
        method: "GET",
        headers: {
            "User-Agent": "Mozilla/5.0 (compatible; test-browser)",
            "Accept": "text/html,application/xhtml+xml",
            "Cookie": extraCookie
                ? `${signupCookies}; ${extraCookie}`
                : signupCookies,
        },
        redirect: "manual",
    });
    expect(callbackResponse.status).toBe(302);
    await callbackResponse.text();

    // extract session cookie
    const setCookieHeader = callbackResponse.headers.get("Set-Cookie");
    expect(setCookieHeader).toBeTruthy();

    const sessionMatch = setCookieHeader?.match(
        /better-auth\.session_token=([^;]+)/,
    );
    expect(sessionMatch).toBeTruthy();
    const sessionToken = sessionMatch?.[1];

    if (!sessionToken) throw new Error("Failed to get session token");
    return sessionToken;
};

export function responseCookies(response: Response) {
    return response.headers
        .getSetCookie()
        .map((entry) => entry.split(";")[0])
        .join("; ");
}

/** Enrolls the fixture user just as a browser and an authenticator app would. */
export async function enrollAuthenticator(sessionToken: string) {
    const headers = {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
        Cookie: `better-auth.session_token=${sessionToken}`,
    };
    const setup = await SELF.fetch(
        "http://localhost:3000/api/auth/two-factor/enable",
        { method: "POST", headers, body: "{}" },
    );
    expect(setup.status).toBe(200);
    const { totpURI, backupCodes } = (await setup.json()) as {
        totpURI: string;
        backupCodes: string[];
    };
    const secret = new URL(totpURI).searchParams.get("secret");
    if (!secret) throw new Error("Missing authenticator setup key");
    const otp = createOTP(base32.decode(secret));
    const invalid = await SELF.fetch(
        "http://localhost:3000/api/auth/two-factor/verify-totp",
        { method: "POST", headers, body: JSON.stringify({ code: "invalid" }) },
    );
    expect(invalid.ok).toBe(false);
    const session = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        { headers },
    );
    expect(await session.json()).toMatchObject({
        user: { twoFactorEnabled: false },
    });
    const enrollmentStep = Math.floor(Date.now() / 30_000);
    const enrollmentCode = await otp.hotp(enrollmentStep);
    const verify = await SELF.fetch(
        "http://localhost:3000/api/auth/two-factor/verify-totp",
        {
            method: "POST",
            headers,
            body: JSON.stringify({ code: enrollmentCode }),
        },
    );
    expect(verify.status).toBe(200);
    // Turning 2FA on replaces the session, so the fixture token stops working.
    const sessionCookie = verify.headers
        .get("Set-Cookie")
        ?.match(/better-auth\.session_token=[^;]+/)?.[0];
    if (!sessionCookie) throw new Error("Expected session cookie");
    // Use the following step for immediate sign-in without reusing enrollment.
    return {
        enrollmentCode,
        nextCode: await otp.hotp(enrollmentStep + 1),
        backupCodes,
        sessionCookie,
    };
}

export const test = base.extend<Fixtures>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    log: async ({}, use) => {
        await ensureConfigured({ level: "trace" });
        await use(getLogger(["test"]));
    },
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        const mocks = createFetchMock(createMocks(), { logRequests: true });
        await use(mocks);
        await teardownFetchMock();
    },
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    auth: async ({}, use) => {
        const auth = createAuthClientInstance();
        await use(auth);
    },
    sessionToken: async ({ mocks }, use) => {
        await mocks.enable("github", "tinybird");
        const sessionToken = await signInWithGithub();
        mocks.clear();
        await use(sessionToken);
    },
    // Signed directly: session-token.test.ts covers minting over HTTP.
    accountToken: async ({ sessionToken: _sessionToken }, use) => {
        // Each test has an isolated DB with exactly one user, signed in above.
        const user = await drizzle(env.DB)
            .select({ id: userTable.id })
            .from(userTable)
            .get();
        if (!user) throw new Error("Missing fixture user");
        await use(
            await signSessionToken({
                secret: env.BETTER_AUTH_SECRET,
                userId: user.id,
            }),
        );
    },
    apiKey: async ({ accountToken }, use) => {
        const created = await createApiKeyViaApi(accountToken, {
            name: "test-api-key",
        });
        await use(created.key);
    },
    /**
     * API key for a user with pack balance, enabling paidOnly model access.
     * Grants 100 pollen pack balance via direct DB update.
     */
    paidApiKey: async ({ accountToken }, use) => {
        // Each test has an isolated DB with exactly one user — update all users
        const db = drizzle(env.DB);
        await db.update(userTable).set({ packBalance: 100 });

        const created = await createApiKeyViaApi(accountToken, {
            name: "paid-test-api-key",
        });
        await use(created.key);
    },
    pubApiKey: async ({ accountToken }, use) => {
        const created = await createApiKeyViaApi(accountToken, {
            name: "test-api-key",
            type: "publishable",
        });
        const pubApiKey = created.key;
        expect(pubApiKey.startsWith("pk_")).toBe(true);
        await use(pubApiKey);
    },
    restrictedApiKey: async ({ accountToken }, use) => {
        const created = await createApiKeyViaApi(accountToken, {
            name: "restricted-test-key",
            allowedModels: ["text", "image"],
        });
        await use(created.key);
    },
    exhaustedBudgetApiKey: async ({ accountToken }, use) => {
        const created = await createApiKeyViaApi(accountToken, {
            name: "exhausted-budget-key",
            pollenBudget: 0,
        });
        await use(created.key);
    },
    budgetedApiKey: async ({ accountToken }, use) => {
        const { key, id } = await createApiKeyViaApi(accountToken, {
            name: "budgeted-test-key",
            pollenBudget: 100,
        });
        await use({ key, id });
    },
});
