import { apiKey, defaultKeyHasher } from "@better-auth/api-key";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
    and,
    eq,
    getTableColumns,
    isNull,
    lt,
    or,
    type SQL,
    sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import { HTTPException } from "hono/http-exception";
import { byopClientAllowsMarkup } from "../billing/markup.ts";
import { clientBucket } from "../client-ip.ts";
import { asD1Retry, isD1Queued } from "../d1-calls.ts";
import * as schema from "../db/better-auth.ts";
import {
    AGENT_RUN_TOKEN_PREFIX,
    type AgentRunClaims,
    verifyAgentRunToken,
} from "./agent-run-token.ts";
import { parseMetadata } from "./api-key-metadata.ts";
import { isUserBanned } from "./ban.ts";
import { parseGithubIdList } from "./github-id-list.ts";
import {
    SESSION_TOKEN_PREFIX,
    type SessionTokenEnv,
    verifySessionToken,
} from "./session-token.ts";

const PUBLISHABLE_KEY_PREFIX = "pk";
const PUBLISHABLE_KEY_REFUSAL =
    "Publishable keys (pk_) only identify your app and can't authenticate requests. Let users pay through Pollinations Pay: https://gen.pollinations.ai/docs/tag/pollinations-pay. On a server, use a secret key (sk_) from https://enter.pollinations.ai/keys.";

export type AuthUser = typeof schema.user.$inferSelect;

export interface AuthenticatedApiKey {
    id: string;
    name?: string;
    permissions?: Record<string, string[]>;
    metadata?: Record<string, unknown>;
    pollenBalance?: number | null;
    expiresAt?: Date | null;
    /** Charges never fall through to the owner's paid balance. */
    questPollenOnly?: boolean;
    byopClientKeyId?: string | null;
    byopClientName?: string | null;
    byopClientUserId?: string | null;
    /** True when deduction will add BYOP markup. Set at auth so preflight matches. */
    byopMarkupApplies?: boolean;
    rawKey?: string;
}

export interface ApiKeyAuthResult {
    user?: AuthUser;
    /** Absent for a session token: the account owner, with no key restrictions. */
    apiKey?: AuthenticatedApiKey;
    rawApiKey: string;
    agentRun?: AgentRunClaims;
}

export interface ApiKeyAuthBindings extends SessionTokenEnv {
    DB: D1Database;
    STAGING_ALLOWED_GITHUB_IDS?: string;
    STAGING_ALLOWED_EMAILS?: string;
    INVALID_KEY_RATE_LIMITER?: RateLimit;
    KEY_LOOKUP_BUDGET?: RateLimit;
}

export class BannedAccountError extends Error {
    constructor(message = "Account banned") {
        super(message);
        this.name = "BannedAccountError";
    }
}

export class StagingAccessDeniedError extends Error {
    constructor() {
        super("staging is invite-only");
        this.name = "StagingAccessDeniedError";
    }
}

/**
 * Throws StagingAccessDeniedError if the env is staging and the user is not in
 * either staging allowlist. No-op outside staging.
 * Fails closed: a missing user or empty/missing allowlists deny access.
 *
 * Called at request-time (every API-key or session-cookie request) to defend
 * against pre-existing sessions/keys that predate the lockdown. See #11137.
 */
export function assertStagingAccess(
    env: {
        ENVIRONMENT?: string;
        STAGING_ALLOWED_GITHUB_IDS?: string;
        STAGING_ALLOWED_EMAILS?: string;
    },
    user:
        | { githubId?: number | null; email?: string | null }
        | null
        | undefined,
): void {
    if (env.ENVIRONMENT !== "staging") return;
    const allowedGithubIds = parseGithubIdList(env.STAGING_ALLOWED_GITHUB_IDS);
    const allowedEmails = parseEmailList(env.STAGING_ALLOWED_EMAILS);
    const ghId = user?.githubId;
    const email = normalizeEmail(user?.email);
    if (
        (!ghId || !allowedGithubIds.has(Number(ghId))) &&
        (!email || !allowedEmails.has(email))
    ) {
        throw new StagingAccessDeniedError();
    }
}

export function parseEmailList(raw: string | undefined | null): Set<string> {
    if (!raw) return new Set();
    const emails = new Set<string>();
    for (const part of raw.split(",")) {
        const normalized = normalizeEmail(part);
        if (normalized) emails.add(normalized);
    }
    return emails;
}

function normalizeEmail(value: string | null | undefined): string | null {
    const normalized = value?.trim().toLowerCase();
    return normalized?.includes("@") ? normalized : null;
}

/** How many leading characters of a key are stored in plain text as `start`. */
export const API_KEY_START_LENGTH = 10;

/** A new raw key: `pk_` + 16 or `sk_` + 32 random alphanumerics. */
export function generateApiKey(prefix: string | undefined): string {
    const keyLength = prefix === PUBLISHABLE_KEY_PREFIX ? 16 : 32;
    const chars =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const randomBytes = crypto.getRandomValues(new Uint8Array(keyLength));
    const key = Array.from(
        randomBytes,
        (byte) => chars[byte % chars.length],
    ).join("");
    return prefix ? `${prefix}_${key}` : key;
}

export function createApiKeyPlugin() {
    return apiKey({
        enableMetadata: true,
        deferUpdates: true,
        defaultPrefix: PUBLISHABLE_KEY_PREFIX,
        defaultKeyLength: 16,
        minimumNameLength: 1,
        maximumNameLength: 253,
        startingCharactersConfig: {
            charactersLength: API_KEY_START_LENGTH,
        },
        customKeyGenerator: (options: { prefix: string | undefined }) =>
            generateApiKey(options.prefix),
        keyExpiration: {
            minExpiresIn: 0,
            // Override Better Auth's 365-day default with JavaScript Date's range.
            maxExpiresIn: 100_000_000,
        },
        rateLimit: {
            enabled: false,
        },
    });
}

export function createApiKeyAuth(
    env: ApiKeyAuthBindings,
    ctx?: Pick<ExecutionContext, "waitUntil">,
) {
    const db = drizzle(env.DB);
    return betterAuth({
        basePath: "/api/auth",
        database: drizzleAdapter(db, {
            schema,
            provider: "sqlite",
        }),
        advanced: {
            backgroundTasks: ctx
                ? {
                      handler: (promise: Promise<unknown>) => {
                          ctx.waitUntil(promise.catch(() => undefined));
                      },
                  }
                : undefined,
        },
        plugins: [createApiKeyPlugin()],
        telemetry: { enabled: false },
    });
}

export function extractApiKey(request: Request): string | null {
    const auth = request.headers.get("authorization");
    // HTTP auth schemes are case-insensitive and allow one or more spaces.
    const match = auth?.match(/^Bearer\s+(\S+)\s*$/i);
    if (match?.[1]) return match[1];

    // E2B's SDKs send the key in X-API-KEY.
    const headerKey = request.headers.get("x-api-key");
    if (headerKey) return headerKey;

    // Query keys end up in access logs, referrers and browser history. Their
    // owner can rotate them; agent run and session tokens cannot be revoked,
    // so they are Bearer-only.
    const queryKey = new URL(request.url).searchParams.get("key");
    return queryKey?.startsWith(AGENT_RUN_TOKEN_PREFIX) ||
        queryKey?.startsWith(SESSION_TOKEN_PREFIX)
        ? null
        : queryKey;
}

export function assertNotBanned(user: {
    banned?: boolean | null;
    banExpires?: Date | string | null;
    banReason?: string | null;
}): void {
    if (!isUserBanned(user)) return;
    throw new BannedAccountError(
        user.banReason ? `Account banned: ${user.banReason}` : "Account banned",
    );
}

// A key that is unknown, disabled or expired stays rejected from the cache for
// this long, so a flood repeating bad keys stops reaching D1.
const INVALID_KEY_CACHE_SECONDS = 300;
// Let manual unbans take effect quickly, and never cache past a temporary ban.
const BANNED_KEY_CACHE_SECONDS = 30;
// A key that just passed is trusted this long at one location, so a client
// repeating requests, refused or served, reaches D1 once per window instead of
// hundreds of times a second. A top-up, budget change, revocation or ban is
// seen this much later; money is still set aside against the live balance.
const VALID_KEY_CACHE_SECONDS = 10;
// "Last used" is shown to the owner; minute precision is not needed, and a
// write per request was most of D1's load during the 2026-10-27 floods.
const LAST_REQUEST_WRITE_INTERVAL_MS = 5 * 60_000;
// Each made-up key costs D1 one lookup. An address that sent more of them than
// INVALID_KEY_RATE_LIMITER allows (120 a minute) is refused this long before D1; a
// working key already remembered at this location is still served.
const KEY_GUESSING_BLOCK_SECONDS = 60;

export type KeyLookupOutcome = "valid" | "rejected" | "error";

export async function authenticateApiKeyRequest(opts: {
    /** Reuse a successful key lookup for VALID_KEY_CACHE_SECONDS. */
    rememberValid?: boolean;
    onKeyGuessingBlock?: () => void;
    /**
     * Called with the lookup's outcome when KEY_LOOKUP_BUDGET would have
     * refused it. The budget only measures for now: the lookup still runs.
     */
    onKeyLookupOverBudget?: (outcome: KeyLookupOutcome) => void;
    request: Request;
    env: ApiKeyAuthBindings;
    ctx?: Pick<ExecutionContext, "waitUntil">;
}): Promise<ApiKeyAuthResult | null> {
    const rawApiKey = extractApiKey(opts.request);
    if (!rawApiKey) return null;

    // pk_ keys are App Keys: public OAuth client IDs, never credentials.
    if (rawApiKey.startsWith(`${PUBLISHABLE_KEY_PREFIX}_`)) {
        throw new HTTPException(401, { message: PUBLISHABLE_KEY_REFUSAL });
    }

    if (rawApiKey.startsWith(AGENT_RUN_TOKEN_PREFIX)) {
        return authenticateAgentRunToken(rawApiKey, opts);
    }
    if (rawApiKey.startsWith(SESSION_TOKEN_PREFIX)) {
        return authenticateSessionToken(rawApiKey, opts.env);
    }

    // Better Auth's verifyApiKey does this lookup plus two awaited writes per
    // call (last_request and updated_at). Our keys use none of its quota or
    // rate-limit features, so look the key up by hash directly.
    const keyHash = await defaultKeyHasher(rawApiKey);
    const invalidKeyCacheKey = new Request(
        new URL(`/__invalid-api-key/${keyHash}`, opts.request.url),
    );
    const invalidKeys = await caches.open("invalid-api-keys");
    const cached = await invalidKeys.match(invalidKeyCacheKey);
    if (cached) {
        // Invalid keys have an empty entry; banned keys preserve the refusal.
        const message = await cached.text();
        if (message) throw new BannedAccountError(message);
        return null;
    }

    const validKeyCacheKey = new Request(
        new URL(`/__valid-api-key/${keyHash}`, opts.request.url),
    );
    if (opts.rememberValid) {
        // A key that expired meanwhile falls through to the live lookup,
        // which remembers the refusal.
        const row = await recallValidRow(validKeyCacheKey);
        const result = row && toActiveAuthResult(row, rawApiKey, opts.env);
        if (result) return result;
    }

    // Internal calls between Workers carry no client address and are not
    // counted. Other people's Workers share one Cloudflare address, so each
    // is counted by its own domain.
    const ip = clientBucket(opts.request.headers);
    const guessingKey = new Request(
        new URL(
            `/__key-guessing/${encodeURIComponent(ip ?? "")}`,
            opts.request.url,
        ),
    );
    if (ip && (await invalidKeys.match(guessingKey))) {
        opts.onKeyGuessingBlock?.();
        throw new HTTPException(429, {
            message:
                "Too many invalid API keys from this address. Retry in a minute.",
        });
    }

    // Counted per location, just before the D1 lookup nothing above served.
    let overBudget = false;
    try {
        const counted = await opts.env.KEY_LOOKUP_BUDGET?.limit({
            key: "key-lookup",
        });
        overBudget = counted?.success === false;
    } catch {
        // Only measures: a failing counter must not stop authentication.
    }
    const report = (outcome: KeyLookupOutcome) => {
        if (overBudget) opts.onKeyLookupOverBudget?.(outcome);
    };
    let row: Awaited<ReturnType<typeof selectApiKeyRow>>;
    try {
        row = await selectApiKeyRow(opts.env, eq(schema.apikey.key, keyHash));
    } catch (error) {
        report("error");
        throw error;
    }
    let result: ReturnType<typeof toActiveAuthResult>;
    try {
        result = toActiveAuthResult(row, rawApiKey, opts.env);
    } catch (error) {
        report("rejected");
        // BYOP users regain access as soon as the app owner's ban is lifted.
        if (
            error instanceof BannedAccountError &&
            row &&
            isUserBanned(row.user)
        ) {
            const remainingSeconds = row.user.banExpires
                ? Math.floor(
                      (row.user.banExpires.getTime() - Date.now()) / 1000,
                  )
                : BANNED_KEY_CACHE_SECONDS;
            const seconds = Math.min(
                BANNED_KEY_CACHE_SECONDS,
                remainingSeconds,
            );
            if (seconds > 0) {
                runInBackground(
                    invalidKeys.put(
                        invalidKeyCacheKey,
                        new Response(error.message, {
                            headers: { "Cache-Control": `max-age=${seconds}` },
                        }),
                    ),
                    opts.ctx,
                );
            }
        }
        throw error;
    }
    report(result && row ? "valid" : "rejected");
    if (!result || !row) {
        const remember = invalidKeys.put(
            invalidKeyCacheKey,
            new Response(null, {
                headers: {
                    "Cache-Control": `max-age=${INVALID_KEY_CACHE_SECONDS}`,
                },
            }),
        );
        runInBackground(remember, opts.ctx);
        const guesses = ip
            ? await opts.env.INVALID_KEY_RATE_LIMITER?.limit({
                  key: `invalid-key:ip:${ip}`,
              })
            : undefined;
        if (guesses && !guesses.success) {
            runInBackground(
                invalidKeys.put(
                    guessingKey,
                    new Response(null, {
                        headers: {
                            "Cache-Control": `max-age=${KEY_GUESSING_BLOCK_SECONDS}`,
                        },
                    }),
                ),
                opts.ctx,
            );
        }
        return null;
    }

    if (opts.rememberValid) rememberValidRow(validKeyCacheKey, row, opts.ctx);

    const lastRequest = row.apiKey.lastRequest;
    const staleBefore = new Date(Date.now() - LAST_REQUEST_WRITE_INTERVAL_MS);
    if (!lastRequest || lastRequest < staleBefore) {
        const touch = drizzle(opts.env.DB)
            .update(schema.apikey)
            .set({ lastRequest: new Date() })
            .where(
                and(
                    eq(schema.apikey.id, row.apiKey.id),
                    or(
                        isNull(schema.apikey.lastRequest),
                        lt(schema.apikey.lastRequest, staleBefore),
                    ),
                ),
            )
            .run();
        runInBackground(touch, opts.ctx);
    }
    return result;
}

/** A key row that passed at this location within VALID_KEY_CACHE_SECONDS. */
async function recallValidRow(cacheKey: Request): Promise<ApiKeyRow> {
    const validKeys = await caches.open("valid-api-keys");
    const remembered = await validKeys.match(cacheKey);
    if (!remembered) return undefined;
    // Dates were stored as { $date }.
    return JSON.parse(await remembered.text(), (_, value) =>
        value?.$date === undefined ? value : new Date(value.$date),
    );
}

function rememberValidRow(
    cacheKey: Request,
    row: NonNullable<ApiKeyRow>,
    ctx?: Pick<ExecutionContext, "waitUntil">,
): void {
    const body = JSON.stringify(
        row,
        function (this: Record<string, unknown>, key: string, value: unknown) {
            const date = this[key];
            return date instanceof Date ? { $date: date.getTime() } : value;
        },
    );
    const remember = caches.open("valid-api-keys").then((validKeys) =>
        validKeys.put(
            cacheKey,
            new Response(body, {
                headers: {
                    "Cache-Control": `max-age=${VALID_KEY_CACHE_SECONDS}`,
                },
            }),
        ),
    );
    runInBackground(remember, ctx);
}

function runInBackground(
    promise: Promise<unknown>,
    ctx?: Pick<ExecutionContext, "waitUntil">,
): void {
    const settled = promise.catch(() => undefined);
    ctx?.waitUntil(settled);
}

/**
 * The key row that a raw key hashes to, if it can be used: Better Auth's
 * verifyApiKey checks without its per-call writes.
 */
export async function findUsableApiKey(
    env: Pick<ApiKeyAuthBindings, "DB">,
    rawKey: string,
): Promise<typeof schema.apikey.$inferSelect | null> {
    const row = await drizzle(env.DB, { schema }).query.apikey.findFirst({
        where: eq(schema.apikey.key, await defaultKeyHasher(rawKey)),
    });
    if (!row || !isUsable(row)) return null;
    return row;
}

export type ClientKey = {
    key: typeof schema.apikey.$inferSelect;
    owner: AuthUser;
};

/**
 * Resolve a publishable app key (`pk_`) to its row and owner, rejecting keys
 * that are unknown, unusable, not publishable, or owned by a banned user.
 * Single source of truth for consent attribution, OAuth client binding and key
 * minting.
 */
export async function findClientKey(
    env: Pick<ApiKeyAuthBindings, "DB">,
    clientId: string,
): Promise<ClientKey | null> {
    if (!clientId.startsWith(`${PUBLISHABLE_KEY_PREFIX}_`)) return null;
    const key = await findUsableApiKey(env, clientId);
    if (!key || key.prefix !== PUBLISHABLE_KEY_PREFIX) return null;
    const owner = await drizzle(env.DB, { schema }).query.user.findFirst({
        where: eq(schema.user.id, key.referenceId),
    });
    if (!owner || isUserBanned(owner)) return null;
    return { key, owner };
}

function isUsable(key: {
    enabled: boolean | null;
    expiresAt: Date | null;
}): boolean {
    return (
        key.enabled !== false && !(key.expiresAt && key.expiresAt <= new Date())
    );
}

async function authenticateAgentRunToken(
    rawToken: string,
    opts: {
        rememberValid?: boolean;
        request: Request;
        env: ApiKeyAuthBindings;
        ctx?: Pick<ExecutionContext, "waitUntil">;
    },
): Promise<ApiKeyAuthResult | null> {
    const { env } = opts;
    if (!env.BETTER_AUTH_SECRET) return null;

    let claims: AgentRunClaims;
    try {
        claims = await verifyAgentRunToken(rawToken, env.BETTER_AUTH_SECRET);
    } catch {
        return null;
    }

    // An agent run repeats requests like a key does: its parent key's row is
    // remembered the same way, so a busy run reaches D1 once per window.
    const cacheKey = new Request(
        new URL(
            `/__valid-agent-parent/${encodeURIComponent(claims.parentApiKeyId)}`,
            opts.request.url,
        ),
    );
    let row = opts.rememberValid ? await recallValidRow(cacheKey) : undefined;
    let parent = row && toActiveAuthResult(row, rawToken, env);
    if (!parent) {
        row = await selectApiKeyRow(
            env,
            eq(schema.apikey.id, claims.parentApiKeyId),
        );
        parent = toActiveAuthResult(row, rawToken, env);
        if (parent && row && opts.rememberValid)
            rememberValidRow(cacheKey, row, opts.ctx);
    }
    if (!parent) return null;

    // Agent-run tokens leave our control. Keep the parent's generation limits,
    // but never let an agent manage the owner's account or keys.
    const models = parent.apiKey.permissions?.models;
    return {
        ...parent,
        apiKey: {
            ...parent.apiKey,
            permissions: models ? { models } : undefined,
        },
        agentRun: claims,
    };
}

async function authenticateSessionToken(
    rawToken: string,
    env: ApiKeyAuthBindings,
): Promise<ApiKeyAuthResult | null> {
    let userId: string;
    try {
        userId = await verifySessionToken(rawToken, env);
    } catch {
        return null;
    }

    const user = await drizzle(env.DB)
        .select()
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .get();
    if (!user) return null;

    assertNotBanned(user);
    assertStagingAccess(env, user);
    return { user, rawApiKey: rawToken };
}

/**
 * Loads an active API key by ID after another credential has authenticated it.
 * This deliberately does not accept the parent key's raw value so delegated
 * credentials never need to contain or recover that secret.
 */
export async function loadActiveApiKeyAuthResult(opts: {
    apiKeyId: string;
    rawApiKey: string;
    env: ApiKeyAuthBindings;
}): Promise<(ApiKeyAuthResult & { apiKey: AuthenticatedApiKey }) | null> {
    const row = await selectApiKeyRow(
        opts.env,
        eq(schema.apikey.id, opts.apiKeyId),
    );
    return toActiveAuthResult(row, opts.rawApiKey, opts.env);
}

type ApiKeyRow = Awaited<ReturnType<typeof selectApiKeyRow>>;

/**
 * After a brief stall, D1 keeps refusing part of its queue for a few seconds
 * while answering the rest normally. One late retry of this read, at a
 * random point 1–3 s later, can land in that recovery. d1_call_event
 * records the retried call under its SQL marked "-- retry".
 */
async function selectApiKeyRow(env: ApiKeyAuthBindings, where: SQL) {
    try {
        return await queryApiKeyRow(env, where);
    } catch (error) {
        if (!isD1Queued(error)) throw error;
        await new Promise((resolve) =>
            setTimeout(resolve, 1000 + Math.random() * 2000),
        );
        return asD1Retry(() => queryApiKeyRow(env, where));
    }
}

async function queryApiKeyRow(env: ApiKeyAuthBindings, where: SQL) {
    const db = drizzle(env.DB, { schema });
    const byopClientKey = alias(schema.apikey, "byop_client_key");
    const byopOwner = alias(schema.user, "byop_owner");
    const appKey = alias(schema.apikey, "app_key");
    const appOwner = alias(schema.user, "app_owner");
    // The App Key signInApp() names, in its order, so a key is banned with
    // the app it acts for. json_valid skips unparsable metadata.
    const metadata = schema.apikey.metadata;
    const appKeyId = sql`coalesce(case when json_valid(${metadata}) then coalesce(json_extract(${metadata}, '$.signInApp'), json_extract(${metadata}, '$.originAppKeyId')) end, ${schema.apikey.byopClientKeyId})`;
    return db
        .select({
            apiKey: getTableColumns(schema.apikey),
            user: getTableColumns(schema.user),
            byopClientName: byopClientKey.name,
            byopOwner: {
                banned: byopOwner.banned,
                banExpires: byopOwner.banExpires,
            },
            appOwner: {
                banned: appOwner.banned,
                banExpires: appOwner.banExpires,
            },
            byopClientUserId: byopClientKey.referenceId,
            byopClientPrefix: byopClientKey.prefix,
            byopClientEnabled: byopClientKey.enabled,
            byopClientExpiresAt: byopClientKey.expiresAt,
            byopClientMetadata: byopClientKey.metadata,
        })
        .from(schema.apikey)
        .innerJoin(schema.user, eq(schema.user.id, schema.apikey.referenceId))
        .leftJoin(
            byopClientKey,
            eq(byopClientKey.id, schema.apikey.byopClientKeyId),
        )
        .where(where)
        .leftJoin(byopOwner, eq(byopOwner.id, byopClientKey.referenceId))
        .leftJoin(appKey, eq(appKey.id, appKeyId))
        .leftJoin(appOwner, eq(appOwner.id, appKey.referenceId))
        .get();
}

function toActiveAuthResult(
    row: ApiKeyRow,
    rawApiKey: string,
    env: ApiKeyAuthBindings,
): (ApiKeyAuthResult & { apiKey: AuthenticatedApiKey }) | null {
    if (!row || !isUsable(row.apiKey)) return null;
    // The stored type, not the prefix: older App Keys look like plln_pk_….
    const metadata = normalizeMetadata(parseMetadata(row.apiKey.metadata));
    if (metadata?.keyType === "publishable") {
        throw new HTTPException(401, { message: PUBLISHABLE_KEY_REFUSAL });
    }

    assertNotBanned(row.user);
    if (row.byopOwner) assertNotBanned(row.byopOwner);
    if (row.appOwner) assertNotBanned(row.appOwner);
    assertStagingAccess(env, row.user);

    return {
        user: row.user,
        apiKey: {
            id: row.apiKey.id,
            name: row.apiKey.name ?? undefined,
            permissions: normalizePermissions(
                parseMetadata(row.apiKey.permissions),
            ),
            metadata,
            pollenBalance: row.apiKey.pollenBalance ?? null,
            expiresAt: row.apiKey.expiresAt,
            questPollenOnly: row.apiKey.questPollenOnly,
            byopClientKeyId: row.apiKey.byopClientKeyId ?? null,
            byopClientName: row.byopClientName ?? null,
            byopClientUserId: row.byopClientUserId ?? null,
            byopMarkupApplies: byopClientAllowsMarkup(
                {
                    userId: row.byopClientUserId,
                    prefix: row.byopClientPrefix,
                    enabled: row.byopClientEnabled,
                    expiresAt: row.byopClientExpiresAt,
                    metadata: row.byopClientMetadata,
                },
                row.user.id,
            ),
            rawKey: rawApiKey,
        },
        rawApiKey,
    };
}

function normalizePermissions(
    value: unknown,
): Record<string, string[]> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }

    const permissions: Record<string, string[]> = {};
    for (const [key, scopes] of Object.entries(value)) {
        if (!Array.isArray(scopes)) continue;
        const safeScopes = scopes.filter(
            (scope): scope is string => typeof scope === "string",
        );
        if (safeScopes.length || key === "models") {
            permissions[key] = safeScopes;
        }
    }
    return Object.keys(permissions).length ? permissions : undefined;
}

function normalizeMetadata(
    value: unknown,
): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return undefined;
    }
    return value as Record<string, unknown>;
}
