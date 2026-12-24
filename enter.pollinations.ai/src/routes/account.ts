import { defaultKeyHasher } from "@better-auth/api-key";
import type { Logger } from "@logtape/logtape";
import {
    hasAccountPermission,
    requireAccountPermission,
} from "@shared/auth/account-permissions.ts";
import { verifyGrantAgent } from "@shared/auth/agent-run-token.ts";
import {
    API_KEY_START_LENGTH,
    type AuthenticatedApiKey,
    generateApiKey,
} from "@shared/auth/api-key.ts";
import {
    createApiKeyForUser,
    validateRedirectUriFormat,
} from "@shared/auth/api-key-creation.ts";
import { apiKeyExpiresInSchema } from "@shared/auth/api-key-expires-in.ts";
import {
    isPrepaidKey,
    parseMetadata,
    signInApp,
} from "@shared/auth/api-key-metadata.ts";
import {
    CONSENT_PERMISSIONS,
    sanitizeAuthorizeAccountPermissions,
} from "@shared/auth/authorize-config.ts";
import { getAvailableBalance } from "@shared/billing/balance.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import {
    balanceFromAuthenticatedUser,
    getFundedUserBalance,
} from "@shared/billing/internal-automation.ts";
import { claimReward } from "@shared/billing/rewards.ts";
import {
    hasBoughtPack,
    UNPAID_REQUESTS_AT_ONCE,
} from "@shared/billing/wallet-holds.ts";
import { isCommunityEndpointOwnerAllowed } from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import {
    apikey as apikeyTable,
    rewards as rewardsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { fixLink, type RefusalContext } from "@shared/http/fix-link.ts";
import { PermissionRequiredError } from "@shared/http/permission-required-error.ts";
import { validator } from "@shared/middleware/validator.ts";
import { actionRateLimit } from "@shared/rate-limit.ts";
import {
    EXCLUDE_AGENTS_PERMISSION,
    filterKnownModelPermissions,
    keyAllowsModelPermissions,
    keyExcludesAgents,
    toModelPermissions,
} from "@shared/registry/model-permissions.ts";
import { and, desc, eq, isNull } from "drizzle-orm";
import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import {
    accountRateLimit,
    auth,
    sessionTokenRateLimit,
} from "../middleware/auth.ts";
import {
    claimActionCooldown,
    limitAccountAction,
} from "../services/action-cooldown.ts";
import { discordConfigFromEnv } from "../services/discord.ts";
import { listedAppSchema, listListedApps } from "../services/listed-apps.ts";
import {
    checkQuestsForUser,
    previousQuestClaims,
} from "../services/quest-checker.ts";
import { QUEST_CATEGORIES } from "../services/quests/definitions.ts";
import { attributeAppSignup } from "../services/quests/groups/referrals.ts";
import {
    ACCOUNT_SETUP_QUEST_GROUP,
    listQuestCards,
} from "../services/quests/index.ts";
import {
    fetchTinybirdRows,
    requireTinybirdReadToken,
    TinybirdRateLimitError,
} from "../services/tinybird.ts";
import { captureFromRequest } from "../utils/product-analytics.ts";
import { agentsRoutes } from "./agents.ts";
import { communityEndpointsRoutes } from "./community-endpoints.ts";
import { promoCodeRedeemRoutes } from "./promo-codes.ts";
import { sitesRoutes } from "./sites.ts";

const listedAppsResponseSchema = z.object({
    apps: z.array(listedAppSchema).describe("The caller's listed apps"),
});

const DEFAULT_USAGE_DAYS = 30;
const DEFAULT_DAILY_USAGE_DAYS = 90;
const MAX_USAGE_DAYS = 90;
/** Matches activity_earnings_events ENGINE_TTL (12 months). */
const MAX_EARNINGS_DAYS = 365;
const DEFAULT_EARNINGS_DAYS = 90;
const MAX_USAGE_EXPORT_ROWS = 50_000;

const SECONDS_PER_DAY = 86400;
const USAGE_MIN_DATE = "2026-01-01";
const PERIOD_GRANULARITIES = ["day", "week", "month"] as const;
type PeriodGranularity = (typeof PERIOD_GRANULARITIES)[number];

type UsageDebugBindings = CloudflareBindings & {
    USAGE_DEBUG_USER_ID?: string;
};

function resolveUsageTargetUserId(
    env: CloudflareBindings,
    currentUserId: string,
    apiKey?: {
        permissions?: Record<string, string[]>;
        metadata?: Record<string, unknown>;
    },
): { userId: string; overridden: boolean } {
    if (apiKey) {
        return { userId: currentUserId, overridden: false };
    }

    const environment = String(env.ENVIRONMENT || "");
    const allowDebugOverride =
        environment === "local" ||
        environment === "development" ||
        environment === "dev";

    if (!allowDebugOverride) {
        return { userId: currentUserId, overridden: false };
    }

    const debugUserId = (env as UsageDebugBindings).USAGE_DEBUG_USER_ID?.trim();
    if (!debugUserId) {
        return { userId: currentUserId, overridden: false };
    }

    return {
        userId: debugUserId,
        overridden: debugUserId !== currentUserId,
    };
}

// Schema for creating an API key via the API
const CreateKeySchema = z.object({
    name: z.string().min(1).max(253).describe("Name for the API key"),
    type: z
        .enum(["secret", "publishable"])
        .optional()
        .default("secret")
        .describe(
            "Key type: secret (sk_) or publishable app key (pk_). Use publishable to create an app key.",
        ),
    expiresIn: apiKeyExpiresInSchema
        .optional()
        .describe("Expiry in seconds from now"),
    allowedModels: z
        .array(z.string())
        .nullable()
        .optional()
        .describe(
            "Models this key can use. A category (text, image, video, audio, 3d, embedding, realtime, decision, safety) allows every model in it, including models added later; a model ID or alias from /models allows only that model and is stored as its canonical ID. null = all models",
        ),
    excludeAgents: z
        .boolean()
        .optional()
        .describe(
            "Exclude agent models from this key's model access. When true, the key can use text models but not agents.",
        ),
    pollenBudget: z
        .number()
        .min(0)
        .nullable()
        .optional()
        .describe(
            "Remaining key budget in US dollars. A request’s estimate must fit the budget to start. Its final charge can exceed the budget. Secret keys use null for unlimited. Publishable keys accept null, omission, or 0 and always use 0.",
        ),
    questPollenOnly: z
        .boolean()
        .optional()
        .describe(
            "Use only the Quest balance. It must cover the request estimate, and paid-only models are unavailable. Keys created by a Quest-balance-only key inherit this restriction.",
        ),
    accountPermissions: z
        .array(z.enum(CONSENT_PERMISSIONS))
        .nullable()
        .optional()
        .describe(
            'Account permissions (e.g. ["usage"]). Include "keys" to let the new key create keys too, and "machines" to let it run hosted sandboxes.',
        ),
    redirectUris: z
        .array(z.string())
        .optional()
        .describe(
            "Allowed OAuth redirect URIs for publishable app keys. Required for OAuth app flows. Must be https:// except http:// loopback URIs for local apps. Matching pins scheme, host, port, and path; one trailing slash is ignored. If the registered URI has no query, incoming query params are allowed; if it has a query, the query must match exactly. Loopback ports are matched port-agnostically.",
        ),
    earningsEnabled: z
        .boolean()
        .optional()
        .describe(
            "Enable developer earnings for publishable app keys. Defaults to false; send true to opt in.",
        ),
    description: z.string().optional().describe("Note shown with the key"),
    consent: z
        .object({
            requestedClientId: z.string().optional(),
            redirectUri: z.string().optional(),
            redirectOrigin: z.string().optional(),
            deviceUserCode: z.string().optional(),
        })
        .optional()
        .describe(
            "Set by the consent screen when a user authorizes an app: binds the key to the app's publishable key and verifies the redirect URI or device code against it.",
        ),
});

// Same fields as creation; omitted fields stay unchanged and null clears.
const UpdateKeySchema = CreateKeySchema.pick({
    allowedModels: true,
    excludeAgents: true,
    pollenBudget: true,
    questPollenOnly: true,
    accountPermissions: true,
    redirectUris: true,
    earningsEnabled: true,
    description: true,
}).extend({
    name: CreateKeySchema.shape.name.optional(),
    expiresAt: z
        .string()
        .datetime({ offset: true })
        .nullable()
        .optional()
        .transform((val) => (val == null ? val : new Date(val)))
        .describe("Expiry as an ISO 8601 timestamp. null = never expires"),
});

// A grant link from an agent run names the agent, signed by gen over the key
// and the one category, model or account permission it asks for.
const GrantAgentSchema = z.intersection(
    z.union([
        z.object({ category: z.string().min(1) }),
        z.object({ model: z.string().min(1) }),
        z.object({ permission: z.string().min(1) }),
    ]),
    z.object({ agent: z.string().min(1), sig: z.string().min(1) }),
);

/**
 * A key can't give another key more than it has itself: the key it creates or
 * edits ends up with account permissions, models and lifetime within its own
 * (null is no limit), and a key with a budget can only hand out budget taken
 * from its own, so its keys can't outspend it together. The account owner (no
 * key) can grant anything. Returns the budget taken from the calling key.
 */
async function grantFromCallerKey(
    db: D1Database,
    callerKey: AuthenticatedApiKey | undefined,
    grant: {
        appKey?: boolean;
        accountPermissions?: string[] | null;
        allowedModels: string[] | null;
        expiresAt: Date | null;
        pollenBudget: number | null;
    },
    budgetToReserve = grant.pollenBudget ?? 0,
    {
        strictModels = true,
        ownerUserId,
    }: { strictModels?: boolean; ownerUserId?: string } = {},
): Promise<number> {
    if (!callerKey) return 0;
    const deny = (message: string): never => {
        throw new HTTPException(403, { message });
    };

    if (
        callerKey.expiresAt &&
        !(grant.expiresAt && grant.expiresAt <= callerKey.expiresAt)
    ) {
        deny("An API key can't grant a key that outlives it");
    }

    // An App Key (pk_) is a public app ID, not a credential: it holds no
    // account permissions, models or budget, whatever older rows still store.
    if (grant.appKey) return 0;

    const accountPermissions = callerKey.permissions?.account ?? [];
    if (
        sanitizeAuthorizeAccountPermissions(grant.accountPermissions)?.some(
            (permission) => !accountPermissions.includes(permission),
        )
    ) {
        deny("An API key can only grant account permissions it has");
    }

    const models = callerKey.permissions?.models;
    if (
        models &&
        !(
            grant.allowedModels &&
            (await keyAllowsModelPermissions(db, models, grant.allowedModels, {
                strict: strictModels,
                ownerUserId,
            }))
        )
    ) {
        deny("An API key can only grant models it can use");
    }

    if (typeof callerKey.pollenBalance !== "number") return 0;
    if (grant.pollenBudget === null) {
        deny(
            "An API key with a budget can only grant a budget, taken from its own",
        );
    }
    if (budgetToReserve <= 0) return 0;
    const { ok } = await atomicReserveApiKeyBalance(
        drizzle(db),
        callerKey.id,
        budgetToReserve,
    );
    if (!ok) deny("This API key's budget is too low to grant that budget");
    return budgetToReserve;
}

function parsePermissions(
    raw: string | null | undefined,
): Record<string, string[]> | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * A key can only edit or revoke keys that are already within its own limits,
 * so it can't cut down or remove a key that can do more than it can. Budgets
 * aren't compared by amount: a key with a budget can't manage a key without
 * one, but still manages the keys it funded after spending its own down. The
 * account owner (no key) can manage every key.
 */
async function requireKeyWithinCallerKey(
    c: RefusalContext & { env: { DB: D1Database } },
    callerKey: AuthenticatedApiKey | undefined,
    key: typeof apikeyTable.$inferSelect,
): Promise<void> {
    if (!callerKey) return;
    const db = c.env.DB;
    const appKey = key.prefix === "pk";
    const permissions = parsePermissions(key.permissions);
    if (
        keyExcludesAgents(callerKey.permissions) &&
        !keyExcludesAgents(permissions)
    ) {
        throw new HTTPException(403, {
            message:
                "An API key that excludes agents can only manage keys that exclude agents",
        });
    }
    const within =
        !(callerKey.questPollenOnly && !key.questPollenOnly && !appKey) &&
        (await grantFromCallerKey(
            db,
            callerKey,
            {
                appKey,
                accountPermissions: permissions?.account ?? null,
                allowedModels: permissions?.models ?? null,
                expiresAt: key.expiresAt,
                pollenBudget: key.pollenBalance,
            },
            0,
            // A model removed from the catalog cannot be called, so it must
            // not stop another key from editing or revoking this key.
            { strictModels: false, ownerUserId: key.referenceId },
        ).then(
            () => true,
            (error) => {
                if (error instanceof HTTPException && error.status === 403)
                    return false;
                throw error;
            },
        ));
    if (!within) {
        throw signInToManage(
            c,
            key.id,
            "An API key can only edit or revoke keys within its own account permissions, models, expiry and budget.",
        );
    }
}

/** A refusal only the signed-in owner can fix, on that key's own page. */
function signInToManage(c: RefusalContext, id: string, reason: string) {
    const fixUrl = fixLink(c, "/edit-key", { id });
    return new PermissionRequiredError(
        `${reason} Sign in to manage this key at ${fixUrl}`,
        fixUrl,
    );
}

// The JSON shape of a key in the list and update responses; never the hash.
function formatKey(key: typeof apikeyTable.$inferSelect) {
    const permissions = parsePermissions(key.permissions);
    const publicPermissions = permissions
        ? Object.fromEntries(
              Object.entries(permissions).filter(
                  ([name]) => name !== EXCLUDE_AGENTS_PERMISSION,
              ),
          )
        : null;
    return {
        id: key.id,
        name: key.name,
        start: key.start,
        prefix: key.prefix,
        createdAt: key.createdAt,
        expiresAt: key.expiresAt,
        lastRequest: key.lastRequest,
        permissions: publicPermissions,
        excludeAgents: keyExcludesAgents(permissions),
        metadata: parseMetadata(key.metadata),
        pollenBalance: key.pollenBalance,
        questPollenOnly: key.questPollenOnly,
        enabled: key.enabled,
        byopClientKeyId: key.byopClientKeyId,
    };
}

// CSV escape helper
const escapeCSV = (val: string | number | boolean | null) => {
    if (val === null || val === undefined) return "";
    if (typeof val === "number") return String(val);
    const raw = String(val);
    const str = /^[\t\r\n]|^\s*[=+\-@]/.test(raw) ? `'${raw}` : raw;
    if (str.includes(",") || str.includes('"') || str.includes("\n")) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
};

function toCsv<T>(columns: readonly (keyof T & string)[], rows: T[]): string {
    return [
        columns.join(","),
        ...rows.map((row) =>
            columns
                .map((col) =>
                    escapeCSV(row[col] as string | number | boolean | null),
                )
                .join(","),
        ),
    ].join("\n");
}

function addUtcDays(date: Date, days: number): Date {
    const next = new Date(date);
    next.setUTCDate(next.getUTCDate() + days);
    return next;
}

type UsageWindow = {
    since: string;
    until: string;
    filenamePart: string;
};

type UsageWindowDates = {
    sinceDate: Date;
    untilDate: Date;
};

type UsagePeriod = {
    granularity?: PeriodGranularity;
    period?: string;
};

function startOfUtcDay(year: number, monthIndex: number, day: number): Date {
    return new Date(Date.UTC(year, monthIndex, day, 0, 0, 0, 0));
}

function parseUtcDayPeriod(period: string): UsageWindowDates | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const sinceDate = startOfUtcDay(year, month - 1, day);
    if (
        sinceDate.getUTCFullYear() !== year ||
        sinceDate.getUTCMonth() !== month - 1 ||
        sinceDate.getUTCDate() !== day
    ) {
        return null;
    }
    return { sinceDate, untilDate: addUtcDays(sinceDate, 1) };
}

function parseUtcMonthPeriod(period: string): UsageWindowDates | null {
    const match = /^(\d{4})-(\d{2})$/.exec(period);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const sinceDate = startOfUtcDay(year, month - 1, 1);
    if (
        sinceDate.getUTCFullYear() !== year ||
        sinceDate.getUTCMonth() !== month - 1
    ) {
        return null;
    }
    const untilDate = startOfUtcDay(year, month, 1);
    return { sinceDate, untilDate };
}

function parseUtcWeekPeriod(period: string): UsageWindowDates | null {
    const match = /^(\d{4})-W(\d{2})$/.exec(period);
    if (!match) return null;
    const isoYear = Number(match[1]);
    const isoWeek = Number(match[2]);
    if (isoWeek < 1 || isoWeek > 53) return null;

    // ISO week 1 is the week containing Jan 4. Weeks start on Monday.
    const jan4 = startOfUtcDay(isoYear, 0, 4);
    const jan4Day = jan4.getUTCDay() || 7;
    const weekOneMonday = addUtcDays(jan4, 1 - jan4Day);
    const sinceDate = addUtcDays(weekOneMonday, (isoWeek - 1) * 7);

    if (getUtcIsoWeekPeriod(sinceDate) !== period) return null;

    return { sinceDate, untilDate: addUtcDays(sinceDate, 7) };
}

function getUtcIsoWeekPeriod(date: Date): string {
    const utcDate = startOfUtcDay(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
    );
    const day = utcDate.getUTCDay() || 7;
    const thursday = addUtcDays(utcDate, 4 - day);
    const isoYear = thursday.getUTCFullYear();
    const yearStart = startOfUtcDay(isoYear, 0, 1);
    const isoWeek = Math.ceil(
        ((thursday.getTime() - yearStart.getTime()) / (SECONDS_PER_DAY * 1000) +
            1) /
            7,
    );
    return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

function buildUsageWindowFromPeriod({
    granularity,
    period,
}: UsagePeriod): UsageWindowDates | null {
    if (!granularity || !period) return null;

    if (granularity === "day") return parseUtcDayPeriod(period);
    if (granularity === "week") return parseUtcWeekPeriod(period);
    if (granularity === "month") return parseUtcMonthPeriod(period);

    granularity satisfies never;
    return null;
}

const toTinybirdDateTime = (date: Date) =>
    date.toISOString().slice(0, 19).replace("T", " ");

function resolveUsageWindow(
    days: number,
    period: UsagePeriod,
    timezone = "UTC",
): UsageWindow {
    const hasPeriodParam = period.granularity || period.period;
    const periodWindow = buildUsageWindowFromPeriod(period);
    if (hasPeriodParam && !periodWindow) {
        throw new HTTPException(400, {
            message:
                "Invalid usage period. Use granularity=day&period=YYYY-MM-DD, granularity=week&period=YYYY-WNN, or granularity=month&period=YYYY-MM.",
        });
    }

    // These dates carry wall-calendar values; Tinybird interprets the bounds
    // in the requested zone, including its offset at each midnight.
    const calendar = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
            timeZone: timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        })
            .formatToParts(new Date())
            .map(({ type, value }) => [type, value]),
    );
    const today = startOfUtcDay(
        Number(calendar.year),
        Number(calendar.month) - 1,
        Number(calendar.day),
    );
    if (periodWindow) {
        const minDate = new Date(`${USAGE_MIN_DATE}T00:00:00.000Z`);
        if (
            periodWindow.untilDate <= minDate ||
            periodWindow.sinceDate > today
        ) {
            throw new HTTPException(400, {
                message: `Usage period must overlap ${USAGE_MIN_DATE} through today.`,
            });
        }
    }

    const { sinceDate, untilDate } = periodWindow ?? {
        sinceDate: addUtcDays(today, 1 - days),
        untilDate: addUtcDays(today, 1),
    };

    return {
        since: toTinybirdDateTime(sinceDate),
        until: toTinybirdDateTime(untilDate),
        filenamePart:
            period.granularity && period.period
                ? `${period.granularity}-${period.period}`
                : `${days}d`,
    };
}

function parseCommaSeparatedQueryList(value?: string): string[] {
    return value
        ? Array.from(
              new Set(
                  value
                      .split(",")
                      .map((id) => id.trim())
                      .filter((id) => id.length > 0),
              ),
          ).sort()
        : [];
}

const commaSeparatedQueryList = z
    .string()
    .optional()
    .transform(parseCommaSeparatedQueryList);

const timezoneQuerySchema = z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_./+-]*$/)
    .refine((timezone) => {
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: timezone });
            return true;
        } catch {
            return false;
        }
    }, "Invalid IANA time zone")
    .transform(
        (timezone) =>
            new Intl.DateTimeFormat("en-US", {
                timeZone: timezone,
            }).resolvedOptions().timeZone,
    )
    .default("UTC")
    .describe(
        "IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC.",
    );

// Query params schema for usage
const usageQuerySchema = z.object({
    format: z.enum(["json", "csv"]).optional().default("json"),
    limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(MAX_USAGE_EXPORT_ROWS)
        .optional()
        .default(100),
    // Pagination cursor: the last row's `timestamp` as returned (UTC
    // "YYYY-MM-DD HH:MM:SS") or as ISO 8601. Tinybird's DateTime() rejects
    // ISO, so convert it; the column has second precision, so dropping
    // milliseconds loses nothing.
    before: z
        .union([
            z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
            z.iso
                .datetime({ offset: true })
                .transform((value) => toTinybirdDateTime(new Date(value))),
        ])
        .optional(),
    before_event_id: z.string().optional(), // Stable tie-breaker for same-second timestamps
    days: z.coerce
        .number()
        .int()
        .min(1)
        .max(MAX_USAGE_DAYS)
        .optional()
        .default(DEFAULT_USAGE_DAYS),
    granularity: z.enum(PERIOD_GRANULARITIES).optional(),
    period: z.string().optional(),
    timezone: timezoneQuerySchema,
    api_key_ids: commaSeparatedQueryList,
    models: commaSeparatedQueryList,
});

// Query params schema for daily usage
const usageDailyQuerySchema = z.object({
    format: z.enum(["json", "csv"]).optional().default("json"),
    days: z.coerce
        .number()
        .int()
        .min(1)
        .max(MAX_USAGE_DAYS)
        .optional()
        .default(DEFAULT_DAILY_USAGE_DAYS),
    granularity: z.enum(PERIOD_GRANULARITIES).optional(),
    period: z.string().optional(),
    timezone: timezoneQuerySchema,
    api_key_ids: commaSeparatedQueryList,
});

const earningsQuerySchema = usageDailyQuerySchema
    .omit({ api_key_ids: true })
    .extend({
        days: z.coerce
            .number()
            .int()
            .min(1)
            .max(MAX_EARNINGS_DAYS)
            .optional()
            .default(DEFAULT_EARNINGS_DAYS),
    });

const earningsTransactionsQuerySchema = usageQuerySchema
    .pick({
        limit: true,
        before: true,
        before_event_id: true,
        granularity: true,
        period: true,
        timezone: true,
    })
    .extend({
        before_source: z.string().optional(),
        before_entity_id: z.string().optional(),
        days: z.coerce
            .number()
            .int()
            .min(1)
            .max(MAX_EARNINGS_DAYS)
            .optional()
            .default(DEFAULT_USAGE_DAYS),
    })
    .refine(
        ({ before, before_event_id, before_source, before_entity_id }) => {
            const cursor = [
                before,
                before_event_id,
                before_source,
                before_entity_id,
            ];
            return (
                cursor.every((value) => value === undefined) ||
                cursor.every((value) => value !== undefined)
            );
        },
        {
            message:
                "Earnings pagination requires before, before_event_id, before_source, and before_entity_id together",
        },
    );

// Response schema for daily usage OpenAPI documentation
const dailyUsageRecordSchema = z.object({
    date: z
        .string()
        .describe(
            "Date bucket in the requested timezone: YYYY-MM-DD, or the hour YYYY-MM-DD HH:00:00 when `granularity=day`",
        ),
    api_key_id: z.string().describe("API key id used for these requests"),
    api_key: z
        .string()
        .nullable()
        .describe("API key name used for these requests"),
    model: z.string().nullable().describe("Model used"),
    meter_source: z
        .string()
        .nullable()
        .describe(
            "Billing source: 'tier' = Quest balance, 'pack' = paid balance",
        ),
    requests: z.number().describe("Number of requests"),
    cost_usd: z.number().describe("Total cost in USD"),
});

type DailyUsageRecord = z.infer<typeof dailyUsageRecordSchema>;

const dailyUsageResponseSchema = z.object({
    usage: z
        .array(dailyUsageRecordSchema)
        .describe("Array of daily usage records"),
    count: z.number().describe("Number of records returned"),
});

const USAGE_CSV_COLUMNS = [
    "timestamp",
    "type",
    "model",
    "api_key",
    "api_key_type",
    "meter_source",
    "input_text_tokens",
    "input_cached_tokens",
    "input_cache_write_tokens",
    "input_audio_tokens",
    "input_audio_seconds",
    "input_image_tokens",
    "output_text_tokens",
    "output_reasoning_tokens",
    "output_audio_tokens",
    "output_audio_seconds",
    "output_image_tokens",
    "output_video_seconds",
    "cost_usd",
    "response_time_ms",
] as const;

const DAILY_USAGE_CSV_COLUMNS = [
    "date",
    "api_key_id",
    "api_key",
    "model",
    "meter_source",
    "requests",
    "cost_usd",
] as const;

const EARNINGS_CSV_COLUMNS = [
    "date",
    "source",
    "entity_id",
    "entity_name",
    "requests",
    "baseline_price",
    "pollen_earned",
    "paid_earned",
    "tier_earned",
    "cost_usd",
    "reward_rate",
] as const;

const developerEarningsRowSchema = z.object({
    date: z
        .string()
        .describe(
            "Date bucket in the requested timezone: YYYY-MM-DD, or the hour YYYY-MM-DD HH:00:00 when `granularity=day`; empty string on rollup rows",
        ),
    entity_id: z
        .string()
        .describe("Earning entity ID (App Key or community model)"),
    entity_name: z.string().describe("Earning entity display name"),
    source: z
        .enum(["byop_markup", "community_model"])
        .describe("Reward source, such as byop_markup or community_model"),
    requests: z.number().describe("Number of billed requests"),
    paid_requests: z
        .number()
        .describe("Billed requests paid from paid balance"),
    tier_requests: z
        .number()
        .describe("Billed requests paid from tier balance"),
    baseline_price: z
        .number()
        .describe("Model cost before markup (sum over the bucket)"),
    pollen_earned: z
        .number()
        .describe("Developer credit earned over the bucket"),
    paid_earned: z
        .number()
        .describe("Developer credit earned from paid-balance spend"),
    tier_earned: z
        .number()
        .describe("Developer credit earned from Quest balance spend"),
    cost_usd: z
        .number()
        .describe(
            "Reward basis total for the bucket. App earnings use the charge to the user. Community model earnings use the model price.",
        ),
    reward_rate: z.number().describe("Average reward or markup rate applied"),
});

type DeveloperEarningsRow = z.infer<typeof developerEarningsRowSchema>;

const developerEarningsResponseSchema = z.object({
    daily: z
        .array(developerEarningsRowSchema)
        .describe("Per-(date, earning entity) buckets for the period"),
    perEntity: z
        .array(developerEarningsRowSchema)
        .describe("Per-earning-entity rollups for the period"),
});

const developerEarningsTransactionSchema = z.object({
    timestamp: z
        .string()
        .describe("Request timestamp in UTC (YYYY-MM-DD HH:mm:ss format)"),
    cursor_event_id: z.string().describe("Stable event id"),
    cursor_source: z.string().describe("Earning source used for pagination"),
    cursor_entity_id: z
        .string()
        .describe("Earning entity id used for pagination"),
    entity_name: z.string().describe("Earning entity display name"),
    model: z.string().nullable().describe("Model used for generation"),
    meter_source: z
        .string()
        .nullable()
        .describe(
            "Billing source: 'tier' = tier balance, 'pack' = paid balance",
        ),
    pollen_earned: z.number().describe("Developer credit earned"),
});

type DeveloperEarningsTransaction = z.infer<
    typeof developerEarningsTransactionSchema
>;

const developerEarningsTransactionsResponseSchema = z.object({
    transactions: z
        .array(developerEarningsTransactionSchema)
        .describe("Earning transaction records"),
    count: z.number().describe("Number of records returned"),
});

// Per-entity rollups derived from the daily buckets; reward_rate is the
// request-weighted average.
function rollupEarningsByEntity(
    daily: DeveloperEarningsRow[],
): DeveloperEarningsRow[] {
    const byEntity = new Map<
        string,
        DeveloperEarningsRow & { weightedRate: number }
    >();
    for (const row of daily) {
        const key = `${row.source}:${row.entity_id}`;
        const entry = byEntity.get(key);
        if (!entry) {
            byEntity.set(key, {
                ...row,
                date: "",
                weightedRate: row.reward_rate * row.requests,
            });
            continue;
        }
        entry.requests += row.requests;
        entry.paid_requests += row.paid_requests;
        entry.tier_requests += row.tier_requests;
        entry.baseline_price += row.baseline_price;
        entry.pollen_earned += row.pollen_earned;
        entry.paid_earned += row.paid_earned;
        entry.tier_earned += row.tier_earned;
        entry.cost_usd += row.cost_usd;
        entry.weightedRate += row.reward_rate * row.requests;
    }
    return Array.from(byEntity.values())
        .map(({ weightedRate, ...row }) => ({
            ...row,
            reward_rate: row.requests > 0 ? weightedRate / row.requests : 0,
        }))
        .sort((left, right) => right.pollen_earned - left.pollen_earned);
}

// Shared tail for the detailed-usage endpoints (/usage, /key/usage):
// fetch a page from the activity usage transactions pipe, return the cursor for
// JSON pagination, but keep CSV output on its established public columns.
async function respondDetailedUsage(
    c: Pick<Context<Env>, "env" | "json">,
    log: Logger,
    params: {
        userId: string;
        apiKeyIds?: string[];
        models?: string[];
        filenamePrefix: string;
        filenamePeriod: string;
        format: "json" | "csv";
        limit: number;
        since: string;
        until: string;
        before?: string;
        beforeEventId?: string;
        timezone: string;
    },
): Promise<Response> {
    const tinybirdOrigin = new URL(c.env.TINYBIRD_INGEST_URL).origin;
    const tinybirdToken = requireTinybirdReadToken(c.env);

    try {
        const usage = await fetchTinybirdRows<UsageRecordWithCursor>(
            tinybirdOrigin,
            "/v0/pipes/activity_usage_transactions.json",
            tinybirdToken,
            {
                user_id: params.userId,
                api_key_ids:
                    params.apiKeyIds && params.apiKeyIds.length > 0
                        ? params.apiKeyIds.join(",")
                        : undefined,
                models:
                    params.models && params.models.length > 0
                        ? params.models.join(",")
                        : undefined,
                limit: params.limit.toString(),
                since: params.since,
                until: params.until,
                timezone: params.timezone,
                before: params.before,
                before_event_id: params.beforeEventId,
            },
        );

        if (params.format === "csv") {
            const csv = toCsv(USAGE_CSV_COLUMNS, usage);
            return new Response(csv, {
                headers: {
                    "Content-Type": "text/csv",
                    "Content-Disposition": `attachment; filename="${params.filenamePrefix}-${usage.length}-rows-${params.filenamePeriod}-${new Date().toISOString().split("T")[0]}.csv"`,
                },
            });
        }

        return c.json({ usage, count: usage.length });
    } catch (error) {
        if (error instanceof HTTPException) throw error;
        log.error("Error fetching usage");
        return c.json({ error: "Failed to fetch usage data" }, 500);
    }
}

// Response schemas for OpenAPI documentation
const profileResponseSchema = z.object({
    githubUsername: z.string().nullable().describe("GitHub username if linked"),
    image: z
        .string()
        .nullable()
        .describe("Profile picture URL (e.g. GitHub avatar)"),
    communityEndpointsAllowed: z
        .boolean()
        .describe(
            "Whether the account is allowed to manage community endpoints.",
        ),
    discordAvailable: z
        .boolean()
        .describe("Whether Discord account connections are available."),
    name: z
        .string()
        .nullable()
        .optional()
        .describe(
            "User's display name (only returned when the key has `account:profile`)",
        ),
    email: z
        .email()
        .nullable()
        .optional()
        .describe(
            "User's email address (only returned when the key has `account:profile`)",
        ),
});

const accountBalanceSchema = z.object({
    total: z
        .number()
        .describe(
            "Sum of the available Quest and paid balances. For a regular model, one eligible balance must cover the request estimate on its own. Paid-only models use only the paid balance.",
        ),
    tier: z
        .number()
        .describe(
            "Spendable Quest balance, never below 0; zero while restricted",
        ),
    paid: z.number().describe("Paid balance remaining, never below 0"),
    heldTier: z
        .number()
        .optional()
        .describe("Locked Quest balance, excluded from total and tier"),
    questPollenRestricted: z
        .boolean()
        .optional()
        .describe(
            "Whether Quest balance spending is locked until a purchase or account review",
        ),
    requestLimit: z
        .number()
        .optional()
        .describe(
            "Maximum concurrent paid requests. Omitted after a credit pack purchase of $2 or more through Stripe.",
        ),
});

const balanceResponseSchema = z.object({
    balance: z
        .number()
        .describe(
            "Balance remaining for this caller, in US dollars. Budgeted API keys see the key's remaining budget here, not the account total. Sessions and unbudgeted keys see the account total (Quest balance + paid balance).",
        ),
    accountBalance: accountBalanceSchema
        .optional()
        .describe(
            "Quest and paid balances. Visible to dashboard sessions and keys with `account:usage`.",
        ),
});

const accountQuestRewardSchema = z.object({
    id: z.string(),
    questId: z.string().nullable(),
    title: z.string(),
    pollenAmount: z.number(),
    balanceBucket: z.string(),
    earnedAt: z.string(),
    claimedAt: z.string().nullable(),
});

const accountQuestSchema = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    category: z.enum(QUEST_CATEGORIES),
    state: z.enum(["available", "completed", "coming_soon"]),
    status: z.enum(["open", "completed", "coming_soon"]),
    rewardAmount: z.number(),
    balanceBucket: z.enum(["tier", "pack"]),
    url: z.string().nullable(),
    reward: accountQuestRewardSchema.nullable(),
});

const accountQuestsResponseSchema = z.object({
    quests: z.array(accountQuestSchema),
});

const accountQuestRewardsResponseSchema = z.object({
    previousClaims: z
        .record(z.string(), z.enum(["claimed", "unclaimed"]))
        .optional()
        .describe(
            "Dashboard only. One-time quests unavailable after account deletion.",
        ),
    rewards: z.array(
        accountQuestRewardSchema.extend({ url: z.string().nullable() }),
    ),
});

// Per Worker isolate. Only confirmed purchases are remembered, so a first
// purchase is visible immediately. Eviction just causes a fresh D1 lookup.
const knownPackBuyers = new Set<string>();
async function boughtPackForBalance(db: DrizzleD1Database, userId: string) {
    if (knownPackBuyers.has(userId)) return true;
    if (!(await hasBoughtPack(db, userId))) return false;
    if (knownPackBuyers.size >= 4096) knownPackBuyers.clear();
    knownPackBuyers.add(userId);
    return true;
}

const KEY_CREATION_COOLDOWN_SECONDS = 10;
const QUEST_CHECK_THROTTLE_SECONDS = 60;

function formatReward(
    reward: Pick<
        typeof rewardsTable.$inferSelect,
        | "id"
        | "questId"
        | "title"
        | "pollenAmount"
        | "balanceBucket"
        | "earnedAt"
        | "claimedAt"
    >,
) {
    return {
        id: reward.id,
        questId: reward.questId,
        title: reward.title,
        pollenAmount: reward.pollenAmount,
        balanceBucket: reward.balanceBucket,
        earnedAt: new Date(reward.earnedAt).toISOString(),
        claimedAt: reward.claimedAt
            ? new Date(reward.claimedAt).toISOString()
            : null,
    };
}

const usageRecordSchema = z.object({
    timestamp: z
        .string()
        .describe("Request timestamp in UTC (YYYY-MM-DD HH:mm:ss format)"),
    cursor_event_id: z
        .string()
        .describe("Event id used with `before_event_id` for stable pagination"),
    type: z
        .string()
        .describe("Request type (e.g., 'generate.image', 'generate.text')"),
    model: z.string().nullable().describe("Model used for generation"),
    api_key_id: z
        .string()
        .nullable()
        .describe("API key id used for generation"),
    api_key: z.string().nullable().describe("API key display name"),
    api_key_type: z
        .string()
        .nullable()
        .describe("Type of API key ('secret', 'publishable')"),
    meter_source: z
        .string()
        .nullable()
        .describe(
            "Billing source: 'tier' = Quest balance, 'pack' = paid balance",
        ),
    input_text_tokens: z.number().describe("Number of input text tokens"),
    input_cached_tokens: z
        .number()
        .describe("Number of input tokens read from the prompt cache"),
    input_cache_write_tokens: z
        .number()
        .describe(
            "Number of input tokens written to the prompt cache (billed at the cache-write rate)",
        ),
    input_audio_tokens: z.number().describe("Number of input audio tokens"),
    input_audio_seconds: z
        .number()
        .describe("Duration of input audio in seconds (for transcription/STT)"),
    input_image_tokens: z
        .number()
        .describe(
            "Input image usage quantity (provider-specific tokens, images, or megapixels)",
        ),
    output_text_tokens: z.number().describe("Number of output text tokens"),
    output_reasoning_tokens: z
        .number()
        .describe(
            "Number of reasoning tokens (for models with chain-of-thought)",
        ),
    output_audio_tokens: z.number().describe("Number of output audio tokens"),
    output_audio_seconds: z
        .number()
        .describe(
            "Duration of output audio in seconds (for TTS/music generation)",
        ),
    output_image_tokens: z
        .number()
        .describe(
            "Output image usage quantity (provider-specific tokens, images, or megapixels)",
        ),
    output_video_seconds: z
        .number()
        .describe("Duration of output video in seconds"),
    cost_usd: z.number().describe("Cost in USD for this request"),
    response_time_ms: z
        .number()
        .nullable()
        .describe("Response time in milliseconds"),
});

type UsageRecordWithCursor = z.infer<typeof usageRecordSchema>;

const usageResponseSchema = z.object({
    usage: z.array(usageRecordSchema).describe("Array of usage records"),
    count: z.number().describe("Number of records returned"),
});

/**
 * Account routes - profile, balance and usage endpoints, served publicly as
 * gen.pollinations.ai/account. Bearer-only: apps use API keys with permission
 * checks; the dashboard uses a session token minted from its cookie.
 */
/**
 * Reads that clients poll with a secret key. They may reuse a key lookup from
 * the last 10 seconds at one location. Everything else stays live, including
 * GET /key (media checks it before every upload and deletion) and GET /balance
 * (it reads the wallet from the lookup, and must show changes at once).
 */
const CACHED_KEY_READS = new Set([
    "/api/account/profile",
    "/api/account/usage",
    "/api/account/usage/daily",
]);

export const accountRoutes = new Hono<Env>()
    .on("POST", "/keys", actionRateLimit("key-create"))
    .on("PATCH", "/keys/:id", actionRateLimit("key-update"))
    .on("DELETE", "/keys/:id", actionRateLimit("key-revoke"))
    .on("POST", "/keys/:id/rotate", actionRateLimit("key-rotate"))
    .on("PATCH", "/agents/:id", actionRateLimit("agent-update"))
    // `.on()` would type the client's sync response as `unknown`.
    .use("/agents/:id/sync", actionRateLimit("agent-sync"))
    .on("POST", "/my-models/:id/update", actionRateLimit("community-update"))
    .on("POST", "/quests/check", actionRateLimit("quest-check"))
    .on(
        "POST",
        ["/my-models/models", "/my-models/test", "/my-models/:id/test"],
        actionRateLimit("community-probe"),
    )
    .on(
        "POST",
        ["/agents", "/my-models", "/my-models/endpoint-agents"],
        actionRateLimit("community-create"),
    )
    .on("POST", "/sites/:name/upload", actionRateLimit("site-upload"))
    .on("PUT", "/sites/:name", actionRateLimit("site-publish"))
    .on(
        "DELETE",
        ["/sites/:name", "/agents/:id", "/my-models/:id"],
        actionRateLimit("deployment-delete"),
    )
    .use(sessionTokenRateLimit)
    .use(
        auth({
            allowSessionCookie: false,
            allowApiKey: true,
            rememberValidKey: (c) =>
                (c.req.method === "GET" || c.req.method === "HEAD") &&
                CACHED_KEY_READS.has(c.req.path),
        }),
    )
    .use(accountRateLimit)
    // Account responses are per-user and must never be cached by browsers or
    // intermediary proxies. Applied once here so nested routes (agents,
    // my-models, keys, ...) inherit it without repeating it per handler.
    .use("*", async (c, next) => {
        await next();
        c.header("Cache-Control", "private, no-store, max-age=0");
        c.header("Pragma", "no-cache");
    })
    .route("/agents", agentsRoutes)
    .route("/sites", sitesRoutes)
    .route("/my-models", communityEndpointsRoutes)
    .route("/promo-codes", promoCodeRedeemRoutes)
    .get(
        "/profile",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Profile",
            description:
                "Returns your account profile. GitHub username, profile image, and community model access are always returned. Name and email are returned only when the API key has `account:profile`.",
            responses: {
                200: {
                    description: "User profile",
                    content: {
                        "application/json": {
                            schema: resolver(profileResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;
            const includeProfilePII = hasAccountPermission(apiKey, "profile");

            return c.json({
                githubUsername: user.githubUsername ?? null,
                image: user.image ?? null,
                communityEndpointsAllowed:
                    isCommunityEndpointOwnerAllowed(user),
                discordAvailable: Boolean(discordConfigFromEnv(c.env)),
                ...(includeProfilePII && {
                    name: user.name ?? null,
                    email: user.email ?? null,
                }),
            });
        },
    )
    .get(
        "/apps",
        describeRoute({
            tags: ["👤 Account"],
            summary: "List My Apps",
            description:
                "Community app directory listings owned by the account's linked GitHub user, newest approval first. The directory is public, so no extra permission is required (same as `/account/profile`). Returns an empty list when the account has no linked GitHub user or has not listed an app.",
            responses: {
                200: {
                    description: "The caller's listed apps",
                    content: {
                        "application/json": {
                            schema: resolver(listedAppsResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                503: {
                    description:
                        "The app directory is temporarily unavailable; retry after the `Retry-After` delay",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();

            // githubId is written by the OAuth callback only, so read it from
            // the row instead of trusting the session user.
            const account = await drizzle(c.env.DB)
                .select({ githubId: userTable.githubId })
                .from(userTable)
                .where(eq(userTable.id, user.id))
                .limit(1)
                .then((rows) => rows[0]);

            try {
                return c.json({
                    apps: await listListedApps(
                        c.env,
                        account?.githubId ?? null,
                    ),
                });
            } catch (error) {
                // A rate-limited read must not look like "you have no apps",
                // so the dashboard gets a retry signal instead of an empty list.
                if (!(error instanceof TinybirdRateLimitError)) throw error;
                c.header("Retry-After", "60");
                return c.json(
                    {
                        apps: [],
                        error: "The app directory is temporarily unavailable. Please try again.",
                    },
                    503,
                );
            }
        },
    )
    .get(
        "/quests",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Quest Status",
            description:
                "Returns the quest catalog with the authenticated account's read-only status. Globally completed quests and quests earned by the account are both returned as `completed`. API keys require the read-only `account:usage` permission. Claiming rewards remains dashboard-only.",
            responses: {
                200: {
                    description: "Quest status for the authenticated account",
                    content: {
                        "application/json": {
                            schema: resolver(accountQuestsResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "usage");

            const db = drizzle(c.env.DB, { schema });
            const [cards, rewardRows] = await Promise.all([
                listQuestCards({ db, env: c.env }),
                db
                    .select()
                    .from(rewardsTable)
                    .where(eq(rewardsTable.userId, user.id))
                    .orderBy(desc(rewardsTable.earnedAt)),
            ]);

            const rewardsByQuestId = new Map<
                string,
                (typeof rewardRows)[number]
            >();
            for (const reward of rewardRows) {
                if (reward.questId && !rewardsByQuestId.has(reward.questId)) {
                    rewardsByQuestId.set(reward.questId, reward);
                }
            }

            const quests = cards.map((card) => {
                const reward = rewardsByQuestId.get(card.id) ?? null;
                const status =
                    card.state === "coming_soon"
                        ? "coming_soon"
                        : card.state === "completed" || reward
                          ? "completed"
                          : "open";

                return {
                    ...card,
                    status,
                    reward: reward ? formatReward(reward) : null,
                };
            });

            return c.json({ quests });
        },
    )
    .get(
        "/quests/rewards",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Quest Rewards",
            description:
                "Returns every reward the account has earned, newest first, including claim state. API keys require the read-only `account:usage` permission.",
            responses: {
                200: {
                    description: "Quest rewards",
                    content: {
                        "application/json": {
                            schema: resolver(accountQuestRewardsResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization({
                message: "Authentication required to view quest rewards",
            });
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "usage");

            const db = drizzle(c.env.DB, { schema });
            const [rows, previousClaims] = await Promise.all([
                db
                    .select()
                    .from(rewardsTable)
                    .where(eq(rewardsTable.userId, user.id))
                    .orderBy(desc(rewardsTable.earnedAt)),
                c.var.auth.apiKey
                    ? undefined
                    : previousQuestClaims({ db, env: c.env }, user.id),
            ]);
            return c.json({
                previousClaims,
                rewards: rows.map((row) => ({
                    ...formatReward(row),
                    url: row.url,
                })),
            });
        },
    )
    .post("/quests/check", async (c) => {
        await c.var.auth.requireAuthorization({
            message: "Authentication required to check quest rewards",
        });
        if (c.var.auth.apiKey) {
            throw new HTTPException(403, {
                message: "Quest checks require a dashboard session",
            });
        }

        const user = c.var.auth.requireUser();
        await limitAccountAction(c, "quest-check", user.id);
        if (
            !(await claimActionCooldown(
                c,
                user.id,
                "quest-check",
                QUEST_CHECK_THROTTLE_SECONDS,
            ))
        ) {
            return c.json(
                {
                    error: "rate_limited",
                    message:
                        "Quest checks are limited to once per minute. Try again shortly.",
                },
                429,
                { "Retry-After": String(QUEST_CHECK_THROTTLE_SECONDS) },
            );
        }

        return c.json(await checkQuestsForUser(c.env, user.id));
    })
    .post("/quests/rewards/:rewardId/claim", async (c) => {
        await c.var.auth.requireAuthorization({
            message: "Authentication required to claim quest rewards",
        });
        if (c.var.auth.apiKey) {
            throw new HTTPException(403, {
                message: "Reward claims require a dashboard session",
            });
        }

        const user = c.var.auth.requireUser();
        const db = drizzle(c.env.DB, { schema });
        const result = await claimReward(db, {
            rewardId: c.req.param("rewardId"),
            userId: user.id,
        });
        if (!result.reward) {
            throw new HTTPException(404, { message: "Reward not found" });
        }

        return c.json({
            claimed: result.claimed,
            newBalance: result.newBalance,
            reward: formatReward(result.reward),
        });
    })
    .get(
        "/balance",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Balance",
            description:
                "Returns the balance visible to the caller. API keys with a budget always see their remaining budget in `balance` (no scope needed). When the caller can view account usage (`account:usage` or a dashboard session), the response also includes `accountBalance: { total, tier, paid }`. Unbudgeted keys without `account:usage` get 403. Key-scoped usage is `GET /account/key/usage`; account-wide usage is `GET /account/usage`.",
            responses: {
                200: {
                    description: "Balance",
                    content: {
                        "application/json": {
                            schema: resolver(balanceResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key has no budget and is missing `account:usage` permission",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;
            const keyBudget = apiKey?.pollenBalance ?? null;
            const canViewAccount = hasAccountPermission(apiKey, "usage");

            // Unbudgeted keys cannot see any balance without account:usage.
            // Agent runs never get it, but they see their parent key's budget.
            if (keyBudget == null) {
                if (c.var.auth.agentRun) {
                    throw new HTTPException(403, {
                        message:
                            "Agent runs can't read the account balance. Call the agent with a key that has a Pollen budget to see what it can spend.",
                    });
                }
                requireAccountPermission(c, "usage");
            }

            let accountBalance:
                | z.infer<typeof accountBalanceSchema>
                | undefined;
            if (canViewAccount) {
                const db = drizzle(c.env.DB);
                const balances =
                    balanceFromAuthenticatedUser(user) ??
                    (await getFundedUserBalance(db, c.env.DB, user.id));
                const boughtPack = await boughtPackForBalance(db, user.id);
                accountBalance = {
                    total: getAvailableBalance(balances),
                    tier: balances.questPollenRestricted
                        ? 0
                        : Math.max(0, balances.tierBalance),
                    paid: Math.max(0, balances.packBalance),
                    ...(balances.questPollenRestricted
                        ? {
                              heldTier: Math.max(0, balances.tierBalance),
                              questPollenRestricted: true,
                          }
                        : {}),
                    ...(boughtPack
                        ? {}
                        : { requestLimit: UNPAID_REQUESTS_AT_ONCE }),
                };
            }

            // Budgeted keys keep seeing their remaining budget in `balance`.
            const balance =
                keyBudget != null ? keyBudget : (accountBalance?.total ?? 0);

            return c.json(
                accountBalance ? { balance, accountBalance } : { balance },
            );
        },
    )
    .get(
        "/usage",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Usage History",
            description:
                "Returns your request history with per-request details: model used, token counts, cost, and response time. Defaults to the last 30 days, supports up to 90 days via `days`, or exact day/week/month periods via `granularity` and `period`. Supports JSON and CSV export. Each response is capped at 50,000 rows. Use `before` with `before_event_id` for stable cursor-based pagination. API keys require the read-only `account:usage` permission.",
            responses: {
                200: {
                    description: "Usage records",
                    content: {
                        "application/json": {
                            schema: resolver(usageResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        validator("query", usageQuerySchema),
        async (c) => {
            const log = c.get("log").getChild("usage");

            await c.var.auth.requireAuthorization({
                message: "Authentication required to view usage history",
            });

            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;

            requireAccountPermission(c, "usage");

            const {
                format,
                limit,
                before,
                before_event_id: beforeEventId,
                days,
                granularity,
                period,
                timezone,
                api_key_ids: apiKeyIds,
                models,
            } = c.req.valid("query");
            const { userId: usageUserId, overridden: usageUserOverridden } =
                resolveUsageTargetUserId(c.env, user.id, apiKey);
            const usageWindow = resolveUsageWindow(
                days,
                { granularity, period },
                timezone,
            );

            log.debug(
                "Fetching usage: requesterUserId={requesterUserId} targetUserId={targetUserId} override={override} format={format} limit={limit} days={days}",
                {
                    requesterUserId: user.id,
                    targetUserId: usageUserId,
                    override: usageUserOverridden,
                    format,
                    limit,
                    days,
                },
            );

            return respondDetailedUsage(c, log, {
                userId: usageUserId,
                filenamePrefix: "pollinations-usage-latest",
                filenamePeriod: usageWindow.filenamePart,
                format,
                limit,
                apiKeyIds,
                models,
                since: usageWindow.since,
                until: usageWindow.until,
                timezone,
                before,
                beforeEventId,
            });
        },
    )
    .get(
        "/usage/daily",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Daily Usage",
            description:
                "Returns aggregated usage for the requested time window, grouped by date, API key, model, and billing source. Use `days` for rolling windows or `granularity` and `period` for exact day/week/month periods. Useful for dashboards and spending analysis. Supports JSON and CSV export. Requires `account:usage` permission when using API keys.",
            responses: {
                200: {
                    description:
                        "Usage records aggregated by date/API key/model/source",
                    content: {
                        "application/json": {
                            schema: resolver(dailyUsageResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        validator("query", usageDailyQuerySchema),
        async (c) => {
            const log = c.get("log").getChild("usage-daily");

            await c.var.auth.requireAuthorization({
                message: "Authentication required to view usage history",
            });

            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;

            requireAccountPermission(c, "usage");

            const {
                format,
                days,
                granularity,
                period,
                timezone,
                api_key_ids: apiKeyIds,
            } = c.req.valid("query");
            const grain = granularity === "day" ? "hour" : "day";
            const { userId: usageUserId, overridden: usageUserOverridden } =
                resolveUsageTargetUserId(c.env, user.id, apiKey);
            const tinybirdOrigin = new URL(c.env.TINYBIRD_INGEST_URL).origin;
            const tinybirdToken = requireTinybirdReadToken(c.env);
            const window = resolveUsageWindow(
                days,
                { granularity, period },
                timezone,
            );

            try {
                const usage = await fetchTinybirdRows<DailyUsageRecord>(
                    tinybirdOrigin,
                    "/v0/pipes/activity_usage_chart.json",
                    tinybirdToken,
                    {
                        user_id: usageUserId,
                        since: window.since,
                        until: window.until,
                        timezone,
                        grain,
                        api_key_ids:
                            apiKeyIds.length > 0
                                ? apiKeyIds.join(",")
                                : undefined,
                    },
                );

                log.debug(
                    "Fetched daily usage: requesterUserId={requesterUserId} targetUserId={targetUserId} override={override} days={days} count={count}",
                    {
                        requesterUserId: user.id,
                        targetUserId: usageUserId,
                        override: usageUserOverridden,
                        days,
                        count: usage.length,
                    },
                );

                if (format === "csv") {
                    const csv = toCsv(DAILY_USAGE_CSV_COLUMNS, usage);

                    return new Response(csv, {
                        headers: {
                            "Content-Type": "text/csv",
                            "Content-Disposition": `attachment; filename="pollinations-usage-daily-${window.filenamePart}-${new Date().toISOString().split("T")[0]}.csv"`,
                        },
                    });
                }

                return c.json({
                    usage,
                    count: usage.length,
                });
            } catch (error) {
                if (error instanceof HTTPException) throw error;
                log.error("Error fetching daily usage");
                return c.json({ error: "Failed to fetch usage data" }, 500);
            }
        },
    )
    .get(
        "/earnings/transactions",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Earnings Transactions",
            description:
                "Returns recent per-request earnings transactions, newest first. Pass the last row's timestamp and cursor fields as `before`, `before_event_id`, `before_source`, and `before_entity_id` together to fetch the next page. Requires `account:usage` permission when using API keys.",
            responses: {
                200: {
                    description: "Earnings transaction records",
                    content: {
                        "application/json": {
                            schema: resolver(
                                developerEarningsTransactionsResponseSchema,
                            ),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        validator("query", earningsTransactionsQuerySchema),
        async (c) => {
            const log = c.get("log").getChild("earnings-transactions");

            await c.var.auth.requireAuthorization({
                message: "Authentication required to view earnings",
            });

            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;

            requireAccountPermission(c, "usage");

            const {
                limit,
                days,
                granularity,
                period,
                timezone,
                before,
                before_event_id,
                before_source,
                before_entity_id,
            } = c.req.valid("query");
            const { userId: devUserId } = resolveUsageTargetUserId(
                c.env,
                user.id,
                apiKey,
            );
            const window = resolveUsageWindow(
                days,
                { granularity, period },
                timezone,
            );
            const tinybirdOrigin = new URL(c.env.TINYBIRD_INGEST_URL).origin;
            const tinybirdToken = requireTinybirdReadToken(c.env);

            try {
                const transactions =
                    await fetchTinybirdRows<DeveloperEarningsTransaction>(
                        tinybirdOrigin,
                        "/v0/pipes/activity_earnings_transactions.json",
                        tinybirdToken,
                        {
                            dev_user_id: devUserId,
                            limit: limit.toString(),
                            before,
                            before_event_id,
                            before_source,
                            before_entity_id,
                            since: window.since,
                            until: window.until,
                            timezone,
                        },
                    );

                return c.json({ transactions, count: transactions.length });
            } catch (error) {
                if (error instanceof HTTPException) throw error;
                log.error("Error fetching earnings transactions");
                return c.json(
                    { error: "Failed to fetch earnings transactions" },
                    500,
                );
            }
        },
    )
    .get(
        "/earnings",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get Developer Earnings",
            description:
                "Returns developer earnings in one response: per-(date, entity) buckets and per-entity rollups for apps using Pollinations Pay and for community models. Rows include `requests`, `baseline_price`, reward basis `cost_usd`, and `reward_rate`. Use `days` for rolling windows or `granularity` and `period` for exact day/week/month periods. API keys require the read-only `account:usage` permission.",
            responses: {
                200: {
                    description: "Earnings buckets and additive totals",
                    content: {
                        "application/json": {
                            schema: resolver(developerEarningsResponseSchema),
                        },
                    },
                },
                401: { description: "Unauthorized" },
                403: {
                    description:
                        "Permission denied - API key missing `account:usage` permission",
                },
            },
        }),
        validator("query", earningsQuerySchema),
        async (c) => {
            const log = c.get("log").getChild("earnings");

            await c.var.auth.requireAuthorization({
                message: "Authentication required to view earnings",
            });

            const user = c.var.auth.requireUser();
            const apiKey = c.var.auth.apiKey;

            requireAccountPermission(c, "usage");

            const { format, days, granularity, period, timezone } =
                c.req.valid("query");
            const grain = granularity === "day" ? "hour" : "day";
            const { userId: devUserId, overridden: devUserOverridden } =
                resolveUsageTargetUserId(c.env, user.id, apiKey);
            const tinybirdOrigin = new URL(c.env.TINYBIRD_INGEST_URL).origin;
            const tinybirdToken = requireTinybirdReadToken(c.env);
            const window = resolveUsageWindow(
                days,
                { granularity, period },
                timezone,
            );

            try {
                const daily = await fetchTinybirdRows<DeveloperEarningsRow>(
                    tinybirdOrigin,
                    "/v0/pipes/activity_earnings_chart.json",
                    tinybirdToken,
                    {
                        dev_user_id: devUserId,
                        since: window.since,
                        until: window.until,
                        timezone,
                        grain,
                    },
                );
                const perEntity = rollupEarningsByEntity(daily);

                log.debug(
                    "Fetched earnings: requesterUserId={requesterUserId} devUserId={devUserId} override={override} days={days} dailyCount={dailyCount} entityCount={entityCount}",
                    {
                        requesterUserId: user.id,
                        devUserId,
                        override: devUserOverridden,
                        days,
                        dailyCount: daily.length,
                        entityCount: perEntity.length,
                    },
                );

                if (format === "csv") {
                    const csv = toCsv(EARNINGS_CSV_COLUMNS, daily);

                    return new Response(csv, {
                        headers: {
                            "Content-Type": "text/csv",
                            "Content-Disposition": `attachment; filename="pollinations-earnings-${window.filenamePart}-${new Date().toISOString().split("T")[0]}.csv"`,
                        },
                    });
                }

                return c.json({ daily, perEntity });
            } catch (error) {
                if (error instanceof HTTPException) throw error;
                log.error("Error fetching earnings");
                return c.json({ error: "Failed to fetch earnings data" }, 500);
            }
        },
    )
    .get(
        "/keys",
        describeRoute({
            tags: ["👤 Account"],
            summary: "List API Keys",
            description:
                "List all API keys for the current user. Requires `account:keys` permission when using API keys. Secret key values are never returned.",
            responses: {
                200: { description: "List of API keys" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "keys");

            const keys = await drizzle(c.env.DB)
                .select()
                .from(apikeyTable)
                .where(eq(apikeyTable.referenceId, user.id))
                .all();
            return c.json({ data: keys.map(formatKey) });
        },
    )
    .post(
        "/keys",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Create API Key",
            description:
                'Create a new API key. Each account can create one key every 10 seconds across clients. To create an app key, use `type: "publishable"` with `redirectUris`. Publishable app keys default developer earnings off; send `earningsEnabled: true` to opt in. Requires `account:keys` permission when using API keys. The full key value is returned only once in the response. Child keys get the `keys` account permission only when `accountPermissions` requests it. A key created with an API key stays within the account permissions, models and expiry of that key, and inherits its models and expiry when they are omitted. If the calling key has a budget, the new key needs a `pollenBudget`, which is deducted from the budget of the calling key.',
            responses: {
                200: { description: "Created API key with full secret" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                429: {
                    description:
                        "Too many key creation requests. Retry after the indicated delay.",
                },
            },
        }),
        validator("json", CreateKeySchema),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            requireAccountPermission(c, "keys");
            if (
                !(await claimActionCooldown(
                    c,
                    user.id,
                    "key-create",
                    KEY_CREATION_COOLDOWN_SECONDS,
                ))
            ) {
                return c.json(
                    {
                        error: "rate_limited",
                        message: `You can create one key every ${KEY_CREATION_COOLDOWN_SECONDS} seconds. Please retry.`,
                    },
                    429,
                    { "Retry-After": String(KEY_CREATION_COOLDOWN_SECONDS) },
                );
            }

            const {
                name,
                type,
                expiresIn,
                allowedModels,
                excludeAgents,
                pollenBudget,
                questPollenOnly,
                accountPermissions,
                redirectUris,
                earningsEnabled,
                description,
                consent,
            } = c.req.valid("json");

            // createApiKeyForUser keeps redirectUris and earningsEnabled only
            // on publishable keys.
            const metadata = {
                description,
                earningsEnabled,
                redirectUris,
                ...consent,
            };
            const createdVia = consent
                ? "redirect-auth"
                : c.var.auth.apiKey
                  ? "api"
                  : "dashboard";

            // The calling key's model and expiry limits carry over unless the
            // request sets narrower ones.
            const callerKey = c.var.auth.apiKey;
            const callerExcludesAgents = keyExcludesAgents(
                callerKey?.permissions,
            );
            const keyExcludeAgents =
                excludeAgents === undefined
                    ? callerExcludesAgents
                    : excludeAgents;
            if (callerExcludesAgents && !keyExcludeAgents) {
                throw new HTTPException(403, {
                    message:
                        "An API key that excludes agents can only create keys that exclude agents",
                });
            }
            const inheritedModels =
                allowedModels === undefined
                    ? callerKey?.permissions?.models
                    : undefined;
            // A caller may still carry a model ID that has since left the
            // catalog. It cannot be called, so do not copy it into the child
            // (which would also make the child impossible to create).
            const keyModels =
                inheritedModels === undefined
                    ? allowedModels
                    : inheritedModels === null
                      ? null
                      : await filterKnownModelPermissions(
                            c.env.DB,
                            inheritedModels,
                            user.id,
                        );
            // The checked deadline is the one stored, so the time creation
            // takes can't stretch it past the calling key's.
            const keyExpiresAt =
                expiresIn === undefined
                    ? (callerKey?.expiresAt ?? null)
                    : new Date(Date.now() + expiresIn * 1000);
            const budgetTaken = await grantFromCallerKey(
                c.env.DB,
                callerKey,
                {
                    appKey: type === "publishable",
                    accountPermissions,
                    allowedModels: keyModels ?? null,
                    expiresAt: keyExpiresAt,
                    pollenBudget: pollenBudget ?? null,
                },
                undefined,
                { ownerUserId: user.id },
            );

            const created = await createApiKeyForUser({
                authClient: c.var.auth.client,
                dbBinding: c.env.DB,
                userId: user.id,
                name,
                type,
                expiresAt: keyExpiresAt,
                allowedModels: keyModels,
                excludeAgents: keyExcludeAgents,
                pollenBudget,
                // A child key can't spend what its creator can't.
                questPollenOnly:
                    questPollenOnly || (callerKey?.questPollenOnly ?? false),
                accountPermissions,
                metadata,
                defaultCreatedVia: createdVia,
                createdByApiKeyId: callerKey?.id,
                originAppKeyId:
                    callerKey?.byopClientKeyId ??
                    (callerKey?.metadata?.originAppKeyId as string | undefined),
                signInApp: signInApp(callerKey),
            }).catch(async (error) => {
                // Give back the budget taken for a key that wasn't created.
                if (callerKey && budgetTaken) {
                    await atomicAdjustApiKeyBalance(
                        drizzle(c.env.DB),
                        callerKey.id,
                        -budgetTaken,
                    );
                }
                throw error;
            });
            if (created.byopClientKeyId) {
                await attributeAppSignup(
                    drizzle(c.env.DB, { schema }),
                    user.id,
                    created.byopClientKeyId,
                ).catch(() => c.get("log").warn("App sign-up referral failed"));
            }

            // Awarding the first-key quest is a few D1 queries; awaiting it
            // means the balance and quests the caller reads next include it.
            await checkQuestsForUser(c.env, user.id, [
                ACCOUNT_SETUP_QUEST_GROUP,
            ]).catch(() => c.get("log").warn("API key quest check failed"));
            return c.json(created);
        },
    )
    .patch(
        "/keys/:id",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Update API Key",
            description:
                "Update an API key's name, model access, budget, account permissions, expiry, description, or app settings. Omitted fields are unchanged. Requires `account:keys` permission when using API keys. An API key can't update itself, can only edit keys that are within its own account permissions, models, expiry and budget and stay within them, and can't change an app key's `redirectUris`. Raising a budget deducts the increase from a budgeted API key's own budget; extending or removing an expiry deducts the entire resulting budget instead.",
            responses: {
                200: { description: "Updated API key" },
                400: { description: "Invalid update" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Key not found" },
                409: { description: "Key changed during the update" },
                429: {
                    description:
                        "Too many key update requests. Retry after the indicated delay.",
                },
            },
        }),
        validator("json", UpdateKeySchema),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            const callerKey = c.var.auth.apiKey;
            requireAccountPermission(c, "keys");

            const { id } = c.req.param();
            // As with revoking, a key can't change itself.
            if (callerKey?.id === id) {
                throw new HTTPException(403, {
                    message:
                        "Cannot update the API key used to authenticate this request",
                });
            }
            const {
                name,
                allowedModels,
                excludeAgents,
                pollenBudget,
                questPollenOnly,
                accountPermissions,
                expiresAt,
                description,
                redirectUris,
                earningsEnabled,
            } = c.req.valid("json");

            const db = drizzle(c.env.DB);
            const readKey = () =>
                db
                    .select()
                    .from(apikeyTable)
                    .where(
                        and(
                            eq(apikeyTable.id, id),
                            eq(apikeyTable.referenceId, user.id),
                        ),
                    )
                    .get();
            let key = await readKey();
            if (!key) {
                throw new HTTPException(404, { message: "API key not found" });
            }
            if (earningsEnabled !== undefined && key.prefix !== "pk") {
                throw new HTTPException(400, {
                    message:
                        "Developer earnings can only be enabled on App Keys",
                });
            }
            // Same rule as creation: app keys can't spend, so a budget on one
            // would only lock away credit reserved from a budgeted caller key.
            if (
                key.prefix === "pk" &&
                pollenBudget != null &&
                pollenBudget !== 0
            ) {
                throw new HTTPException(400, {
                    message: "Publishable keys must have a budget of 0",
                });
            }
            // As on creation, a publishable key's budget is always 0, so null
            // (unlimited) is stored as 0 rather than clearing the budget.
            const nextPollenBudget =
                key.prefix === "pk" && pollenBudget === null ? 0 : pollenBudget;
            for (const uri of redirectUris ?? []) {
                validateRedirectUriFormat(uri);
            }
            // Redirect URLs decide where an app's sign-ins send users, so
            // only the account owner changes them once the app key exists.
            if (callerKey && redirectUris !== undefined) {
                throw signInToManage(
                    c,
                    id,
                    "An API key can't change an app key's redirect URLs.",
                );
            }
            // As on creation: a key can't grant spending it doesn't have.
            if (
                callerKey?.questPollenOnly &&
                key.prefix !== "pk" &&
                !(questPollenOnly ?? key.questPollenOnly)
            ) {
                throw new HTTPException(403, {
                    message:
                        "A Quest-balance-only key can only edit Quest-balance-only keys",
                });
            }

            // Only the columns a request names are written, so concurrent
            // edits of different fields can't undo each other. null clears a
            // restriction; omitted leaves it unchanged.
            const permissions = parsePermissions(key.permissions) ?? {};
            if (allowedModels !== undefined) {
                if (allowedModels) {
                    permissions.models = await toModelPermissions(
                        c.env.DB,
                        allowedModels,
                        user.id,
                    );
                } else delete permissions.models;
            }
            if (accountPermissions !== undefined) {
                const account =
                    accountPermissions &&
                    sanitizeAuthorizeAccountPermissions(accountPermissions);
                if (account) permissions.account = account;
                else delete permissions.account;
            }
            if (excludeAgents !== undefined) {
                if (excludeAgents) {
                    permissions[EXCLUDE_AGENTS_PERMISSION] = ["true"];
                } else {
                    delete permissions[EXCLUDE_AGENTS_PERMISSION];
                }
            }
            if (
                keyExcludesAgents(callerKey?.permissions) &&
                !keyExcludesAgents(permissions)
            ) {
                throw new HTTPException(403, {
                    message:
                        "An API key that excludes agents can only manage keys that exclude agents",
                });
            }
            const metadataPatch = Object.fromEntries(
                Object.entries({
                    description,
                    redirectUris,
                    earningsEnabled,
                }).filter(([, value]) => value !== undefined),
            );
            // A budgeted key works out its payment from the key as read, so
            // its update only lands while the key's balance and expiry are
            // unchanged; otherwise it could pay twice, or refill for free what
            // the key spent meanwhile. If a concurrent update or the key's
            // spending changed them, the payment goes back and the update
            // starts over from the key as it is now.
            for (let attempt = 1; ; attempt++) {
                await requireKeyWithinCallerKey(c, callerKey, key);
                // Raising a budget takes the difference; an unlimited key
                // counts as having none.
                const budgetChange =
                    nextPollenBudget != null
                        ? nextPollenBudget - (key.pollenBalance ?? 0)
                        : 0;
                const updatedBudget =
                    nextPollenBudget === undefined
                        ? key.pollenBalance
                        : nextPollenBudget;
                // Renewing a grant authorizes all its remaining spending
                // again, even when its budget is unchanged or reduced.
                const extendsExpiry =
                    key.expiresAt !== null &&
                    expiresAt !== undefined &&
                    (expiresAt === null || expiresAt > key.expiresAt);
                // A key can only edit keys that end up within its own limits.
                const budgetTaken = await grantFromCallerKey(
                    c.env.DB,
                    callerKey,
                    {
                        appKey: key.prefix === "pk",
                        accountPermissions: permissions.account ?? null,
                        allowedModels: permissions.models ?? null,
                        expiresAt:
                            expiresAt === undefined ? key.expiresAt : expiresAt,
                        pollenBudget: updatedBudget,
                    },
                    extendsExpiry ? (updatedBudget ?? 0) : budgetChange,
                    // Models the request leaves alone may have left the
                    // catalog since; only newly granted ones must resolve.
                    {
                        strictModels: allowedModels !== undefined,
                        ownerUserId: user.id,
                    },
                );
                const unchangedSinceRead = and(
                    key.pollenBalance === null
                        ? isNull(apikeyTable.pollenBalance)
                        : eq(apikeyTable.pollenBalance, key.pollenBalance),
                    key.expiresAt === null
                        ? isNull(apikeyTable.expiresAt)
                        : eq(apikeyTable.expiresAt, key.expiresAt),
                );

                const [updated] = await db
                    .update(apikeyTable)
                    .set({
                        ...(name !== undefined && { name }),
                        ...(nextPollenBudget !== undefined && {
                            pollenBalance: nextPollenBudget,
                        }),
                        ...(questPollenOnly !== undefined && {
                            questPollenOnly,
                        }),
                        ...(expiresAt !== undefined && { expiresAt }),
                        ...((allowedModels !== undefined ||
                            accountPermissions !== undefined ||
                            excludeAgents !== undefined) && {
                            permissions: Object.keys(permissions).length
                                ? JSON.stringify(permissions)
                                : null,
                        }),
                        ...(Object.keys(metadataPatch).length > 0 && {
                            metadata: JSON.stringify({
                                ...parseMetadata(key.metadata),
                                ...metadataPatch,
                            }),
                        }),
                        updatedAt: new Date(),
                    })
                    .where(
                        typeof callerKey?.pollenBalance === "number"
                            ? and(eq(apikeyTable.id, id), unchangedSinceRead)
                            : eq(apikeyTable.id, id),
                    )
                    .returning();
                if (updated) return c.json(formatKey(updated));

                if (callerKey && budgetTaken) {
                    await atomicAdjustApiKeyBalance(
                        db,
                        callerKey.id,
                        -budgetTaken,
                    );
                }
                if (attempt === 3) {
                    throw new HTTPException(409, {
                        message: "The key changed during the update; try again",
                    });
                }
                key = await readKey();
                if (!key) {
                    throw new HTTPException(404, {
                        message: "API key not found",
                    });
                }
            }
        },
    )
    .get(
        "/keys/:id/grant-agent",
        describeRoute({
            tags: ["👤 Account"],
            description:
                "Confirm which agent a grant link says asked for the grant.",
            hide: ({ c }) => c?.env.ENVIRONMENT !== "development",
        }),
        validator("query", GrantAgentSchema),
        async (c) => {
            await c.var.auth.requireAuthorization();
            c.var.auth.requireUser();
            const { agent, sig, ...grant } = c.req.valid("query");
            // The link reached the owner through the agent, so only gen's
            // signature makes the name trustworthy. This reads nothing from
            // the key, so it needs no ownership check.
            const signed = verifyGrantAgent({
                secret: c.env.BETTER_AUTH_SECRET,
                apiKeyId: c.req.param("id"),
                grant,
                agent,
                sig,
            });
            return c.json({ agent: signed ? agent : null });
        },
    )
    .post(
        "/polli/harness-on",
        validator(
            "json",
            z.object({
                harness: z
                    .string()
                    .regex(/^[a-z0-9-]{1,32}$/)
                    .meta({ example: "opencode" }),
            }),
        ),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            captureFromRequest(c, "polli_harness_on", user.id, {
                harness: c.req.valid("json").harness,
            });
            return c.json({ ok: true });
        },
    )
    .delete(
        "/keys/:id",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Revoke API Key",
            description:
                "Delete/revoke an API key. Requires `account:keys` permission when using API keys. An API key can't revoke itself, and can only revoke keys within its own account permissions, models, expiry and budget.",
            responses: {
                200: { description: "Key revoked" },
                400: { description: "Cannot revoke self" },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Key not found" },
                429: {
                    description:
                        "Too many key revocation requests. Retry after the indicated delay.",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            const callerKey = c.var.auth.apiKey;
            requireAccountPermission(c, "keys");

            const { id } = c.req.param();

            // Prevent self-revocation
            if (callerKey && callerKey.id === id) {
                throw new HTTPException(400, {
                    message:
                        "Cannot revoke the API key used to authenticate this request",
                });
            }

            const db = drizzle(c.env.DB);
            const key = await db
                .select()
                .from(apikeyTable)
                .where(
                    and(
                        eq(apikeyTable.id, id),
                        eq(apikeyTable.referenceId, user.id),
                    ),
                )
                .get();

            if (!key) {
                throw new HTTPException(404, { message: "API key not found" });
            }
            await requireKeyWithinCallerKey(c, callerKey, key);

            await db.delete(apikeyTable).where(eq(apikeyTable.id, id));

            return c.json({ success: true });
        },
    )
    .post(
        "/keys/:id/rotate",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Rotate API Key",
            description:
                "Replace a secret key's value with a new one. The key keeps its ID, name, model access, budget, account permissions, expiry and usage history. The previous value stops working within a few seconds. Agent run tokens (`ag_`) issued with the previous value keep working until they expire, at most 30 minutes later. The new value is returned only once. Requires `account:keys` permission when using API keys, and an API key can only rotate itself.",
            responses: {
                200: { description: "Rotated API key with its new value" },
                400: {
                    description:
                        "Not a secret key, or the key is disabled or expired",
                },
                401: { description: "Unauthorized" },
                403: { description: "Permission denied" },
                404: { description: "Key not found" },
                409: { description: "The key was rotated concurrently" },
                429: {
                    description:
                        "Too many key rotation requests. Retry after the indicated delay.",
                },
            },
        }),
        async (c) => {
            await c.var.auth.requireAuthorization();
            const user = c.var.auth.requireUser();
            const callerKey = c.var.auth.apiKey;
            const { id } = c.req.param();
            // Rotation hands out the key's new value, so another key's
            // rotation would hand over its budget and permissions.
            if (callerKey && callerKey.id !== id) {
                const fixUrl = fixLink(c, "/keys", {});
                throw new PermissionRequiredError(
                    `An API key can only rotate itself. Sign in to rotate keys at ${fixUrl}`,
                    fixUrl,
                );
            }
            requireAccountPermission(c, "keys");
            // Each rotation mints a new value, so the pre-auth per-key limit
            // never repeats; count rotations per account as well.
            await limitAccountAction(c, "key-rotate", user.id);
            const db = drizzle(c.env.DB);
            const key = await db
                .select()
                .from(apikeyTable)
                .where(
                    and(
                        eq(apikeyTable.id, id),
                        eq(apikeyTable.referenceId, user.id),
                    ),
                )
                .get();
            if (!key) {
                throw new HTTPException(404, { message: "API key not found" });
            }
            // The stored type, not the prefix: older keys use plln_ prefixes.
            if (parseMetadata(key.metadata).keyType === "publishable") {
                throw new HTTPException(400, {
                    message: "Only secret keys can be rotated",
                });
            }
            if (
                key.enabled === false ||
                (key.expiresAt && key.expiresAt <= new Date())
            ) {
                throw new HTTPException(400, {
                    message: "Disabled or expired keys can't be rotated",
                });
            }

            // A new hash on the same row keeps every setting and the usage
            // history. Matching the old hash makes a concurrent rotation fail
            // instead of returning a value that was already replaced. A key
            // rotating itself must still hold the value it sent.
            const oldHash = callerKey
                ? await defaultKeyHasher(callerKey.rawKey ?? "")
                : key.key;
            const secret = generateApiKey("sk");
            const [rotated] = await db
                .update(apikeyTable)
                .set({
                    key: await defaultKeyHasher(secret),
                    prefix: "sk",
                    start: secret.slice(0, API_KEY_START_LENGTH),
                    updatedAt: new Date(),
                })
                .where(
                    and(eq(apikeyTable.id, id), eq(apikeyTable.key, oldHash)),
                )
                .returning();
            if (!rotated) {
                throw new HTTPException(409, {
                    message: "This key was just rotated. Reload and try again.",
                });
            }

            return c.json({ ...formatKey(rotated), key: secret });
        },
    )
    .get(
        "/key",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get API Key Info",
            description:
                "Returns information about the API key used in the request: validity, expiry, permissions, and remaining budget. Useful for validating keys without making generation requests.",
            responses: {
                200: {
                    description: "API key status and information",
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.object({
                                    id: z
                                        .string()
                                        .describe(
                                            "Opaque ID for editing this key in the owner’s account",
                                        ),
                                    valid: z
                                        .boolean()
                                        .describe(
                                            "Whether the API key is valid and active",
                                        ),
                                    type: z
                                        .literal("secret")
                                        .describe(
                                            "Always secret: App Keys (pk_) identify apps and can't authenticate",
                                        ),
                                    name: z
                                        .string()
                                        .nullable()
                                        .describe(
                                            "Display name of the API key",
                                        ),
                                    expiresAt: z
                                        .string()
                                        .nullable()
                                        .describe(
                                            "Expiry timestamp in ISO 8601 format, null if never expires",
                                        ),
                                    expiresIn: z
                                        .number()
                                        .nullable()
                                        .describe(
                                            "Seconds until expiry, null if never expires",
                                        ),
                                    permissions: z
                                        .object({
                                            models: z
                                                .array(z.string())
                                                .nullable()
                                                .describe(
                                                    "Model categories (text, image, video, audio, 3d, embedding, realtime, decision, safety) and model IDs this key can use, null = all models allowed",
                                                ),
                                            account: z
                                                .array(z.string())
                                                .nullable()
                                                .describe(
                                                    "List of account permissions, null = no account access",
                                                ),
                                        })
                                        .describe("API key permissions"),
                                    excludeAgents: z
                                        .boolean()
                                        .describe(
                                            "Whether this key excludes agent models",
                                        ),
                                    pollenBudget: z
                                        .number()
                                        .nullable()
                                        .describe(
                                            "Remaining budget for this key in US dollars, null = unlimited (uses user balance)",
                                        ),
                                    questPollenOnly: z
                                        .boolean()
                                        .describe(
                                            "Whether this key spends only the Quest balance, never the paid balance",
                                        ),
                                    userId: z
                                        .string()
                                        .nullable()
                                        .describe(
                                            "Stable id of the user that owns this key — server-attested. Null for x402 prepaid keys.",
                                        ),
                                    byopApp: z
                                        .object({
                                            clientKeyId: z
                                                .string()
                                                .describe(
                                                    "App Key ID associated with this user-authorized key.",
                                                ),
                                            name: z
                                                .string()
                                                .nullable()
                                                .describe(
                                                    "Display name of the app.",
                                                ),
                                            appUser: z
                                                .string()
                                                .nullable()
                                                .describe(
                                                    "User ID of the account that owns the App Key.",
                                                ),
                                        })
                                        .nullable()
                                        .describe(
                                            "Server-attested app attribution for user-authorized keys. Null when the key has no associated App Key.",
                                        ),
                                    signInApp: z
                                        .string()
                                        .nullable()
                                        .describe(
                                            'The app this key acts for: its App Key ID, the web host of an app signed in without one, or "@device" for a sign-in with neither. Keys a key creates inherit it. Null for the account owner\'s own keys.',
                                        ),
                                }),
                            ),
                        },
                    },
                },
                401: {
                    description: "Invalid or missing API key",
                },
            },
        }),
        async (c) => {
            const log = c.get("log").getChild("account-key");

            // This endpoint requires API key authentication
            const apiKey = c.var.auth.apiKey;
            if (!apiKey) {
                log.debug("No API key provided");
                throw new HTTPException(401, {
                    message:
                        "API key required. This endpoint validates API keys.",
                });
            }

            log.debug("Returning status for API key: {keyId}", {
                keyId: apiKey.id,
            });

            const expiry = apiKey.expiresAt;
            const expiresAt = expiry?.toISOString() ?? null;
            const expiresIn = expiry
                ? Math.max(
                      0,
                      Math.floor((expiry.getTime() - Date.now()) / 1000),
                  )
                : null;

            const permissions = {
                models: apiKey.permissions?.models ?? null,
                account: apiKey.permissions?.account ?? null,
            };
            const excludeAgents = keyExcludesAgents(apiKey.permissions);

            const byopApp = apiKey.byopClientKeyId
                ? {
                      clientKeyId: apiKey.byopClientKeyId,
                      name: apiKey.byopClientName ?? null,
                      appUser: apiKey.byopClientUserId ?? null,
                  }
                : null;

            return c.json({
                id: apiKey.id,
                valid: true, // If we got here, the key is valid
                type: "secret" as const,
                name: apiKey.name || null,
                expiresAt,
                expiresIn,
                permissions,
                excludeAgents,
                pollenBudget: apiKey.pollenBalance ?? null,
                questPollenOnly: apiKey.questPollenOnly ?? false,
                // Server-attested identity. Downstream services (media catalog)
                // stamp ownership from these values — never from request
                // params — so user and BYOP app ids cannot be spoofed.
                // Prepaid keys share one holding account, so they have no
                // owner here; media refuses keys without one.
                userId: isPrepaidKey(apiKey)
                    ? null
                    : (c.var.auth.user?.id ?? null),
                byopApp,
                signInApp: signInApp(apiKey) ?? null,
            });
        },
    )
    .get(
        "/key/usage",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Get API Key Usage",
            description:
                "Returns usage history for the API key used in the request. No scope required — a key can always read its own usage. Use `before` with `before_event_id` for stable cursor-based pagination. For account-wide usage across all keys, use `/account/usage` with `account:usage`.",
            responses: {
                200: {
                    description: "Usage records for this key",
                    content: {
                        "application/json": {
                            schema: resolver(usageResponseSchema),
                        },
                    },
                },
                401: {
                    description:
                        "API key required (this endpoint is key-auth only)",
                },
            },
        }),
        validator("query", usageQuerySchema),
        async (c) => {
            const log = c.get("log").getChild("key-usage");
            const apiKey = c.var.auth.apiKey;
            if (!apiKey) {
                throw new HTTPException(401, {
                    message:
                        "API key required. This endpoint is authenticated by API key only.",
                });
            }
            // An agent run holds a token for the caller's key, not their history.
            if (c.var.auth.agentRun) {
                throw new HTTPException(403, {
                    message: "Agent runs can't read key usage",
                });
            }
            const user = c.var.auth.requireUser();

            const {
                format,
                limit,
                before,
                before_event_id: beforeEventId,
                days,
                granularity,
                period,
                timezone,
                models,
            } = c.req.valid("query");
            const usageWindow = resolveUsageWindow(
                days,
                { granularity, period },
                timezone,
            );

            log.debug(
                "Fetching key usage: userId={userId} keyId={keyId} days={days}",
                { userId: user.id, keyId: apiKey.id, days },
            );

            return respondDetailedUsage(c, log, {
                userId: user.id,
                apiKeyIds: [apiKey.id],
                filenamePrefix: "pollinations-key-usage",
                filenamePeriod: usageWindow.filenamePart,
                format,
                limit,
                models,
                since: usageWindow.since,
                until: usageWindow.until,
                timezone,
                before,
                beforeEventId,
            });
        },
    );
