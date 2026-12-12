import { defaultKeyHasher } from "@better-auth/api-key";
import { hasAccountPermission } from "@shared/auth/account-permissions.ts";
import { findUsableApiKey } from "@shared/auth/api-key.ts";
import { apiKeyExpiresInSchema } from "@shared/auth/api-key-expires-in.ts";
import { parseMetadata } from "@shared/auth/api-key-metadata.ts";
import {
    expiryDaysToExpiresIn,
    getGrantedOAuthScope,
    parseScopeList,
} from "@shared/auth/authorize-config.ts";
import { isUserBanned } from "@shared/auth/ban.ts";
import { USER_CODE_LENGTH } from "@shared/auth/device-code.ts";
import { getRealClientIp } from "@shared/client-ip.ts";
import * as schema from "@shared/db/better-auth.ts";
import { validator } from "@shared/middleware/validator.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import {
    hashRateLimitKey,
    limit,
    recordRateLimitRefusal,
} from "@shared/rate-limit.ts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Env } from "../env.ts";
import { type AuthVariables, auth } from "../middleware/auth.ts";
import { captureFromRequest } from "../utils/product-analytics.ts";

type AuthedContext = Context<{
    Bindings: Env["Bindings"];
    Variables: Env["Variables"] & AuthVariables;
}>;

const KV_MIN_TTL = 60;
const DEVICE_CODE_LENGTH = 40;
const POLL_INTERVAL_SECONDS = 10;
const DEFAULT_EXPIRES_IN = 1800; // 30 minutes
// This public route's answer about an app id is reused at one location, so a
// flood naming one app costs D1 its insert only. Approval checks the app again.
const CLIENT_CHECK_CACHE_SECONDS = 60;

type DeviceStatus = "pending" | "approved" | "denied";

/**
 * Body sent by the consent page once it has minted the key. expiresIn is the
 * key's lifetime and is echoed to the CLI as the token's expires_in, so it
 * gets the same validation as key creation and the OAuth code grant.
 */
const ApproveDeviceSchema = z.object({
    userCode: z.string().min(1),
    apiKey: z.string().min(1),
    apiKeyId: z.string().min(1),
    expiresIn: apiKeyExpiresInSchema.nullish(),
    scope: z.string().optional(),
});

// A code request carries a client id, a few space-separated scope words and
// optional key defaults (models, budget, expiry).
// Anyone can send one, and each is stored until it expires, so a large body
// would make a large row.
const DEVICE_CODE_MAX_BODY_BYTES = 1024;
// Clients stop polling when a code expires. Keep expired rows an hour longer
// so a late poll still reads expired_token, then delete them in batches small
// enough not to hold D1 for long.
const EXPIRED_CODE_GRACE_SECONDS = 3600;
const EXPIRED_CODE_BATCH = 500;
const EXPIRED_CODE_MAX_BATCHES = 10;

/** Delete device codes that expired over an hour ago. Runs from the cron. */
export async function deleteExpiredDeviceCodes(db: D1Database) {
    const cutoff = Math.floor(Date.now() / 1000) - EXPIRED_CODE_GRACE_SECONDS;
    for (let batch = 0; batch < EXPIRED_CODE_MAX_BATCHES; batch++) {
        const { meta } = await db
            .prepare(
                "DELETE FROM device_code WHERE id IN (SELECT id FROM device_code WHERE expires_at < ? LIMIT ?)",
            )
            .bind(cutoff, EXPIRED_CODE_BATCH)
            .run();
        if (meta.changes < EXPIRED_CODE_BATCH) return;
    }
}

function isExpired(device: { expiresAt: Date }) {
    return device.expiresAt < new Date();
}

/** Look up a device code by user_code and verify it's pending + not expired. */
async function requirePendingDevice(
    db: ReturnType<typeof drizzle<typeof schema>>,
    userCode: string,
) {
    const device = await db.query.deviceCode.findFirst({
        where: eq(schema.deviceCode.userCode, userCode.toUpperCase()),
    });
    if (!device || device.status !== ("pending" satisfies DeviceStatus)) {
        throw new HTTPException(400, {
            message: "Invalid or already-used device code",
        });
    }
    if (isExpired(device)) {
        throw new HTTPException(400, { message: "Device code expired" });
    }
    return device;
}

/**
 * Reject client ids that cannot be approved. Issuing a code for an unknown or
 * revoked app key only fails later on the consent page with an opaque error,
 * after the CLI has already told the user to approve it.
 */
async function isKnownDeviceClient(
    c: Context<Env>,
    clientId: string,
): Promise<boolean> {
    if (!clientId.startsWith("pk_")) return false;
    const cache = await caches.open("device-clients");
    const cacheKey = new Request(
        new URL(
            `/__device-client/${await defaultKeyHasher(clientId)}`,
            c.req.url,
        ),
    );
    const cached = await cache.match(cacheKey);
    if (cached) return (await cached.text()) === "known";

    // Better Auth's verifyApiKey would add two writes and a sweep per call.
    const key = await findUsableApiKey(c.env, clientId);
    const owner =
        key?.prefix === "pk"
            ? await drizzle(c.env.DB, { schema }).query.user.findFirst({
                  where: eq(schema.user.id, key.referenceId),
              })
            : undefined;
    const known = Boolean(owner && !isUserBanned(owner));
    c.executionCtx.waitUntil(
        cache.put(
            cacheKey,
            new Response(known ? "known" : null, {
                headers: {
                    "Cache-Control": `max-age=${CLIENT_CHECK_CACHE_SECONDS}`,
                },
            }),
        ),
    );
    return known;
}

/** Generate a cryptographically random alphanumeric string. */
export function generateCode(length: number): string {
    const chars =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

/** Generate an uppercase user-friendly code (letters + digits, no ambiguous chars). */
function generateUserCode(length: number): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I/O/0/1
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

/**
 * OAuth-style requests are form-encoded on the wire (RFC 6749 §3.2,
 * RFC 8628 §3.1); JSON is accepted for the pre-discovery clients that have
 * always sent it — including without a content-type header.
 */
export async function parseFormOrJsonBody<TEnv extends Env>(
    c: Context<TEnv>,
    // Fields read as text whatever JSON type they arrive as: a list of
    // strings as "a,b", anything else as its JSON ("10", "false", "{}"), so
    // the caller rejects what it can't read instead of never seeing it.
    textFields: readonly string[] = [],
): Promise<Record<string, string>> {
    const contentType = c.req.header("content-type") ?? "";
    const body = contentType.includes("form")
        ? await c.req.parseBody().catch(() => ({}))
        : await c.req.json<Record<string, unknown>>().catch(() => ({}));
    // Valid JSON can still be null, a primitive or an array: no fields.
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    return Object.fromEntries(
        Object.entries(body).flatMap(([name, value]): [string, string][] => {
            if (typeof value === "string") return [[name, value]];
            if (value != null && textFields.includes(name))
                return [
                    [
                        name,
                        Array.isArray(value) &&
                        value.length > 0 &&
                        value.every((item) => typeof item === "string")
                            ? value.join(",")
                            : JSON.stringify(value),
                    ],
                ];
            return [];
        }),
    );
}

const MAX_DEVICE_MODELS = 50;
// A model category or ID: registry IDs, aliases and community names all use
// letters, digits, dots, underscores, colons, hyphens and slashes. The JSON
// text of an object or array (see parseFormOrJsonBody) does not.
const DEVICE_MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,200}$/;

type DeviceKeyDefaults = {
    models: string | null;
    budget: number | null;
    expiryDays: number | null;
};

/**
 * The key defaults /authorize takes as query parameters: `models` (comma
 * separated), `budget` (dollars) and `expiry` (days). The consent page
 * pre-fills them, clamps the budget like a link, and the user can change them.
 */
export function parseDeviceKeyDefaults(
    body: Record<string, string>,
): DeviceKeyDefaults | { error: string } {
    let models: string | null = null;
    if (body.models) {
        const list = body.models
            .split(",")
            .map((model) => model.trim())
            .filter(Boolean);
        if (
            list.length > MAX_DEVICE_MODELS ||
            !list.every((model) => DEVICE_MODEL_PATTERN.test(model))
        )
            return {
                error: `models must be a comma-separated list of at most ${MAX_DEVICE_MODELS} model IDs or categories`,
            };
        models = list.length ? list.join(",") : null;
    }
    const readNumber = (
        name: "budget" | "expiry",
        isValid: (value: number) => boolean,
    ) => {
        const raw = body[name]?.trim();
        if (!raw) return null;
        const value = Number(raw);
        return isValid(value) ? value : undefined;
    };
    const budget = readNumber(
        "budget",
        (dollars) => Number.isFinite(dollars) && dollars >= 0,
    );
    if (budget === undefined)
        return { error: "budget must be a number of dollars, 0 or more" };
    // Only lifetimes key creation accepts, so approving cannot fail later.
    const expiryDays = readNumber(
        "expiry",
        (days) =>
            apiKeyExpiresInSchema.safeParse(expiryDaysToExpiresIn(days))
                .success,
    );
    if (expiryDays === undefined)
        return { error: "expiry must be a positive number of days" };
    return { models, budget, expiryDays };
}

/**
 * Device Authorization Grant (RFC 8628).
 * All endpoints live under /api/device/*.
 *
 * POST /code     — request a device + user code (called by CLI)
 * GET  /info     — device code metadata for the authorize page
 * POST /approve  — called by the browser after user sets key permissions
 * POST /deny     — called by the browser to deny access
 * POST /token    — polled by the CLI to receive the minted API key
 */
export const deviceRoutes = new Hono<Env>()
    .use(
        "/code",
        bodyLimit({
            maxSize: DEVICE_CODE_MAX_BODY_BYTES,
            onError: (c) =>
                c.json(
                    {
                        error: "invalid_request",
                        error_description: `Request body must be at most ${DEVICE_CODE_MAX_BODY_BYTES} bytes`,
                    },
                    413,
                ),
        }),
    )
    .post("/code", async (c) => {
        await limit(
            c,
            "ACTION_RATE_LIMITER",
            `device-code:ip:${getRealClientIp(c)}`,
            60,
        );
        const body = await parseFormOrJsonBody(c, [
            "models",
            "budget",
            "expiry",
        ]);
        // Sign-ins arrive a few a minute. One app is capped far above that at
        // each location before D1; index.ts caps the route as a whole.
        await limit(
            c,
            "DEVICE_CODE_APP_RATE_LIMITER",
            `app:${await hashRateLimitKey(body.client_id ?? "")}`,
            60,
        );
        const keyDefaults = parseDeviceKeyDefaults(body);
        if ("error" in keyDefaults) {
            return c.json(
                {
                    error: "invalid_request",
                    error_description: keyDefaults.error,
                },
                400,
            );
        }
        if (body.client_id && !(await isKnownDeviceClient(c, body.client_id))) {
            return c.json(
                {
                    error: "invalid_client",
                    error_description: "Unknown or revoked client_id",
                },
                400,
            );
        }

        const deviceCode = generateCode(DEVICE_CODE_LENGTH);
        const userCode = generateUserCode(USER_CODE_LENGTH);
        const expiresAt = new Date(Date.now() + DEFAULT_EXPIRES_IN * 1000);

        const db = drizzle(c.env.DB, { schema });
        const id = crypto.randomUUID();
        await db.insert(schema.deviceCode).values({
            id,
            deviceCode,
            userCode,
            status: "pending" satisfies DeviceStatus,
            expiresAt,
            clientId: body.client_id || null,
            scope: body.scope || null,
            ...keyDefaults,
        });
        captureFromRequest(c, "device_code_issued", "", {
            flow_id: id,
            client_id: (body.client_id ?? "").slice(0, 100),
        });

        const baseUrl = getPublicOrigin(c);
        return c.json({
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: `${baseUrl}/device`,
            verification_uri_complete: `${baseUrl}/device?user_code=${userCode}`,
            expires_in: DEFAULT_EXPIRES_IN,
            interval: POLL_INTERVAL_SECONDS,
        });
    })
    .get("/info", async (c) => {
        const userCode = c.req.query("user_code");
        if (!userCode) {
            throw new HTTPException(400, { message: "user_code required" });
        }

        const db = drizzle(c.env.DB, { schema });
        const device = await db.query.deviceCode.findFirst({
            where: eq(schema.deviceCode.userCode, userCode.toUpperCase()),
        });

        if (!device) {
            return c.json(
                { error: "invalid_code", error_description: "Invalid code" },
                400,
            );
        }

        if (isExpired(device)) {
            return c.json(
                { error: "expired_token", error_description: "Code expired" },
                400,
            );
        }

        return c.json({
            status: device.status,
            scope: device.scope || "",
            clientId: device.clientId || null,
            models: device.models ? device.models.split(",") : null,
            budget: device.budget ?? null,
            expiry: device.expiryDays ?? null,
        });
    })
    .post(
        "/approve",
        auth({ allowApiKey: false, allowSessionCookie: true }),
        validator("json", ApproveDeviceSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const body = c.req.valid("json");

            const db = drizzle(c.env.DB, { schema });
            const device = await requirePendingDevice(db, body.userCode);

            // The browser mints the key first. Check the key itself before
            // handing it to the device, even when the browser omits scope.
            const key = await findUsableApiKey(c.env, body.apiKey);
            const code = parseMetadata(key?.metadata).deviceUserCode;
            if (
                !key ||
                key.id !== body.apiKeyId ||
                key.referenceId !== user.id ||
                key.prefix !== "sk" ||
                typeof code !== "string" ||
                code.toUpperCase() !== device.userCode
            ) {
                throw new HTTPException(400, { message: "Invalid device key" });
            }

            // The device stores the public app key. The approved key stores
            // the app's internal ID, verified at key creation.
            if (device.clientId) {
                const app = await findUsableApiKey(c.env, device.clientId);
                if (app?.prefix !== "pk" || app.id !== key.byopClientKeyId) {
                    throw new HTTPException(400, {
                        message: "Invalid device app",
                    });
                }
            } else if (key.byopClientKeyId) {
                throw new HTTPException(400, { message: "Invalid device app" });
            }

            const requested = new Set(parseScopeList(device.scope));
            const account = parseMetadata(key.permissions).account ?? [];
            if (
                !Array.isArray(account) ||
                account.some((scope) => !requested.has(scope))
            ) {
                throw new HTTPException(400, {
                    message: "Key exceeds requested device scope",
                });
            }
            const granted = getGrantedOAuthScope(requested, account);
            // KV store and D1 update are independent — run concurrently
            await Promise.all([
                c.env.KV.put(
                    `device-key:${device.deviceCode}`,
                    JSON.stringify({
                        key: body.apiKey,
                        keyId: body.apiKeyId,
                        expiresIn: body.expiresIn ?? null,
                        // Granted scope — may be narrower than what the row
                        // stored at issuance ("" = narrowed to zero)
                        scope: granted ?? null,
                    }),
                    // Kept until the device code expires, so a CLI that
                    // polls late still gets the key. KV's minimum is 60s.
                    {
                        expirationTtl: Math.max(
                            KV_MIN_TTL,
                            Math.ceil(
                                (device.expiresAt.getTime() - Date.now()) /
                                    1000,
                            ),
                        ),
                    },
                ),
                db
                    .update(schema.deviceCode)
                    .set({
                        status: "approved" satisfies DeviceStatus,
                        userId: user.id,
                    })
                    .where(eq(schema.deviceCode.id, device.id)),
            ]);
            captureFromRequest(c, "device_approved", user.id, {
                flow_id: device.id,
                client_id: device.clientId ?? "",
            });

            return c.json({ success: true });
        },
    )
    .post(
        "/deny",
        auth({ allowApiKey: false, allowSessionCookie: true }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const body = await parseFormOrJsonBody(c);

            if (!body.userCode) {
                throw new HTTPException(400, {
                    message: "userCode is required",
                });
            }

            const db = drizzle(c.env.DB, { schema });
            const device = await requirePendingDevice(db, body.userCode);

            await db
                .update(schema.deviceCode)
                .set({ status: "denied" satisfies DeviceStatus })
                .where(eq(schema.deviceCode.id, device.id));
            captureFromRequest(c, "device_denied", user.id, {
                flow_id: device.id,
                client_id: device.clientId ?? "",
            });

            return c.json({ success: true });
        },
    )
    .post("/token", async (c) => {
        const body = await parseFormOrJsonBody(c);
        return await exchangeDeviceCode(c, body as DeviceTokenRequest);
    })
    .get(
        "/userinfo",
        auth({ allowApiKey: true, allowSessionCookie: true }),
        (c) => handleUserinfo(c),
    );

export type DeviceTokenRequest = {
    device_code?: string;
    client_id?: string;
    grant_type?: string;
};

/**
 * RFC 8628 §3.4-3.5 device_code → access token exchange.
 * Shared by POST /api/device/token and POST /api/oauth/token
 * (grant_type=urn:ietf:params:oauth:grant-type:device_code).
 */
export async function exchangeDeviceCode(
    c: Context<Env>,
    body: DeviceTokenRequest,
) {
    if (!body.device_code) {
        return c.json(
            {
                error: "invalid_request",
                error_description: "device_code required",
            },
            400,
        );
    }

    // Bound lookups for invented codes by IP, and pace both token URLs by
    // device code even if the client switches networks during authorization.
    const slowDown = (binding: string) => {
        recordRateLimitRefusal(c, binding);
        return c.json({ error: "slow_down" }, 400, {
            "Retry-After": String(POLL_INTERVAL_SECONDS),
        });
    };
    const ipBudget = await c.env.DEVICE_POLL_IP_RATE_LIMITER?.limit({
        key: `ip:${getRealClientIp(c)}`,
    });
    if (ipBudget?.success === false)
        return slowDown("DEVICE_POLL_IP_RATE_LIMITER");
    const codeBudget = await c.env.DEVICE_POLL_RATE_LIMITER?.limit({
        key: await hashRateLimitKey(body.device_code),
    });
    if (codeBudget?.success === false)
        return slowDown("DEVICE_POLL_RATE_LIMITER");
    // All polls together, counted only when one is about to read D1, so a
    // flood of invented codes from many addresses is bounded and a waiting
    // login just polls again.
    const routeBudget = await c.env.PUBLIC_ROUTE_RATE_LIMITER?.limit({
        key: "device-token-lookup",
    });
    if (routeBudget?.success === false)
        return slowDown("PUBLIC_ROUTE_RATE_LIMITER");

    const db = drizzle(c.env.DB, { schema });
    const device = await db.query.deviceCode.findFirst({
        where: eq(schema.deviceCode.deviceCode, body.device_code),
    });

    if (!device) {
        return c.json(
            {
                error: "invalid_grant",
                error_description: "Unknown device code",
            },
            400,
        );
    }

    if (isExpired(device)) {
        return c.json({ error: "expired_token" }, 400);
    }

    // Enforce exact bidirectional client_id binding (RFC 8628 §3.4)
    if ((body.client_id ?? "") !== (device.clientId ?? "")) {
        return c.json(
            {
                error: "invalid_client",
                error_description: "client_id mismatch",
            },
            400,
        );
    }

    switch (device.status) {
        case "pending" satisfies DeviceStatus:
            return c.json({ error: "authorization_pending" }, 400);

        case "denied" satisfies DeviceStatus:
            return c.json({ error: "access_denied" }, 400);

        case "approved" satisfies DeviceStatus: {
            const stored = (await c.env.KV.get(
                `device-key:${device.deviceCode}`,
                "json",
            )) as {
                key: string;
                keyId?: string;
                expiresIn: number | null;
                scope?: string | null;
            } | null;

            // KV may not show a fresh write from another location yet, so
            // keep polling; the key now lives until the code expires.
            if (!stored) {
                return c.json({ error: "authorization_pending" }, 400);
            }

            // Atomically claim single-use redemption before issuing the token
            const [consumed] = await db
                .delete(schema.deviceCode)
                .where(
                    and(
                        eq(schema.deviceCode.id, device.id),
                        eq(
                            schema.deviceCode.status,
                            "approved" satisfies DeviceStatus,
                        ),
                    ),
                )
                .returning({ id: schema.deviceCode.id });
            if (!consumed) {
                return c.json(
                    {
                        error: "invalid_grant",
                        error_description: "Device code already used",
                    },
                    400,
                );
            }
            await c.env.KV.delete(`device-key:${device.deviceCode}`);
            captureFromRequest(c, "device_token_issued", device.userId ?? "", {
                flow_id: device.id,
                client_id: device.clientId ?? "",
                key_id: stored.keyId ?? "",
            });

            return c.json({
                access_token: stored.key,
                token_type: "bearer",
                ...(stored.expiresIn != null && {
                    expires_in: stored.expiresIn,
                }),
                // RFC 6749 §5.1: echo what the user actually granted, which
                // may be narrower than the scope requested at issuance
                ...(stored.scope != null && { scope: stored.scope }),
            });
        }

        default:
            return c.json({ error: "access_denied" }, 400);
    }
}

/**
 * OIDC-shaped userinfo for the current key/session.
 * Shared by GET /api/device/userinfo and GET /api/oauth/userinfo.
 *
 * name/email are PII gated behind the `profile` scope, same as
 * GET /api/account/profile: sessions always see them, API keys only when
 * they carry account:profile. sub/picture/preferred_username (public GitHub
 * identity) are always returned.
 */
export async function handleUserinfo(c: AuthedContext) {
    const user = c.var.auth.requireUser();
    const includeProfilePII = hasAccountPermission(
        c.var.auth.apiKey,
        "profile",
    );
    const db = drizzle(c.env.DB, { schema });
    const row = await db.query.user.findFirst({
        where: eq(schema.user.id, user.id),
        columns: {
            id: true,
            name: true,
            email: true,
            image: true,
            githubUsername: true,
        },
    });
    if (!row) {
        throw new HTTPException(404, { message: "User not found" });
    }
    return c.json({
        sub: row.id,
        ...(includeProfilePII && { name: row.name, email: row.email }),
        picture: row.image,
        preferred_username: row.githubUsername,
    });
}
