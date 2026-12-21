import { getLogger } from "@logtape/logtape";
import {
    hasAccountPermission,
    requireAccountPermission,
} from "@shared/auth/account-permissions.ts";
import {
    assertStagingAccess,
    BannedAccountError,
    extractApiKey,
    loadActiveApiKeyAuthResult,
    StagingAccessDeniedError,
} from "@shared/auth/api-key.ts";
import { isUserBanned } from "@shared/auth/ban.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    handleBalanceDeduction,
    paidBalanceBeforeCharge,
} from "@shared/billing/track-helpers.ts";
import { bytesToHex } from "@shared/client-ip.ts";
import { withoutD1Retry } from "@shared/d1-calls.ts";
import { apikey, user } from "@shared/db/better-auth.ts";
import { sandboxKeep, sandboxPort } from "@shared/db/sandbox.ts";
import { handleError } from "@shared/error.ts";
import { sendToTinybird } from "@shared/events.ts";
import { fixLink } from "@shared/http/fix-link.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { ensureConfigured } from "@shared/logger.ts";
import { requestId } from "@shared/middleware/request-id.ts";
import {
    isIsolatedStaging,
    PUBLIC_URLS,
    STAGING_WORKERS,
} from "@shared/public-urls.ts";
import {
    actionRateLimit,
    limit,
    recordRateLimitRefusal,
} from "@shared/rate-limit.ts";
import { writeRateLimitRefusal } from "@shared/rate-limit-metrics.ts";
import {
    callerRates,
    perSecond,
    SANDBOX_PROVIDERS,
    SANDBOX_TEMPLATES,
    type SandboxProvider,
    sandboxTemplate,
} from "@shared/registry/sandbox.ts";
import {
    priceToEventParams,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { and, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono, type MiddlewareHandler, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Env } from "@/env.ts";
import {
    auth,
    authFromSnapshot,
    type GenerationAuthSnapshot,
} from "@/middleware/auth.ts";
import { logger } from "@/middleware/logger.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import { requestIdentity } from "@/middleware/track.ts";
import {
    requireAccountFunds,
    requiresPaidBalance,
} from "@/utils/generation-access.ts";
import { MAX_RUNNING_PER_USER } from "../durable-objects/SandboxCapacity.ts";
import {
    releaseFunds,
    settleAfterDisconnect,
    type WalletHold,
} from "../utils/wallet-hold.ts";
import {
    azureConfigured,
    azureDomain,
    azureE2b,
    azureIngressToken,
    azureLeaseEnd,
    ENVD_PORT,
    isAzurePath,
    isAzureSandbox,
    OWNER_KEY,
    protectAzurePort,
    proxyEnvd,
    rawSandboxId,
    removeAzurePort,
    SSH_PORT,
    sandboxHost,
} from "./azure-sandboxes.ts";
import { sandboxDocs } from "./e2b-docs.ts";
import { receiveDiscordInteraction } from "./sandbox-discord.ts";

// E2B's control API, forwarded under Pollinations keys. The SDKs talk to the
// sandboxes themselves (commands, files, ports) directly at E2B with the
// per-sandbox tokens these responses carry. Sandboxes of the Azure templates
// run on Azure instead, which answers the same calls (azure-sandboxes.ts).
const E2B_API = "https://api.e2b.app";
// Gen serves E2B's API under this experimental path; the rest of each path is E2B's.
export const E2B_PATH = "/alpha/e2b";
// E2B ends a sandbox's run 24 hours after it starts or resumes.
const MAX_RUN_MS = 24 * 60 * 60_000;
// E2B's lease when connect omits `timeout`.
const DEFAULT_TIMEOUT_SECONDS = 300;
// What `polli auth login` asks for, except `keys`: every process in the box can
// read the login, and `keys` would let it raise any key's budget. polli's
// harnesses then use the login itself instead of keys of their own.
const POLLI_PERMISSIONS = ["profile", "usage", "machines"];
// E2B takes a timeout as 32-bit seconds.
const MAX_TIMEOUT_SECONDS = 2 ** 31 - 1;
// A timeout longer than 10 minutes keeps the sandbox: E2B gets 10 minutes at a
// time, and gen's cron, every 5 minutes, tops it back up to 10 minutes until
// then, past E2B's 24-hour run too. It pays with the key that set the timeout,
// or as the owner when the dashboard set it.
const KEEP_LEASE_SECONDS = 600;
// A request to a shared port wakes its sandbox, or extends a lease that ends
// within a minute, with a connect for E2B's default lease.
const WAKE_MARGIN_MS = 60_000;
// The cron's interval (wrangler.toml), and so the shortest idle timeout.
const CRON_SECONDS = 300;
// A kept sandbox whose CPU averages this much over the cron's last interval
// is busy: a long job (a render, a build) makes no requests. One busy core of
// 16 is 6%.
const BUSY_CPU_PCT = 5;
// A shared port's secret travels in this header unless the share names one,
// such as Telegram's X-Telegram-Bot-Api-Secret-Token.
const PORT_SECRET_HEADER = "X-Pollinations-Secret";
// E2B's `autoResume`, which gen does itself rather than E2B, so each resume
// is paid: the sandbox's metadata names the key that created it, or the
// owner's ID when the dashboard did.
const AUTO_RESUME_KEY = "pollinations_auto_resume";
const CREATOR_KEY_METADATA = "pollinations_api_key_id";

type SandboxDetail = {
    sandboxID: string;
    startedAt: string;
    endAt: string;
    cpuCount: number;
    memoryMB: number;
    state: "running" | "paused";
    idleTimeout?: number;
    metadata?: Record<string, string>;
    lifecycle?: { onTimeout: string; autoResume: boolean };
};

type NewSandbox = {
    templateID?: string;
    envVars?: Record<string, string>;
    timeout?: number;
    metadata?: Record<string, string>;
    autoPause?: boolean;
    autoPauseMemory?: boolean;
    autoResume?: { enabled?: boolean };
    // Not E2B's: see idleTimeoutOf.
    idleTimeout?: number;
    iam?: unknown;
    volumeMounts?: unknown[];
};

type CreatedSandbox = {
    sandboxID: string;
    domain?: string | null;
    envdAccessToken?: string;
    trafficAccessToken?: string | null;
};

type E2bContext = Context<Env>;

// Gen serves every sandbox's envd and ports at <port>-<id>.<SANDBOX_DOMAIN>
// (servePort), for both providers. E2B's SDKs build those URLs from the
// `domain` they are given, so callers reach sandboxes through gen.
const publicSandboxId = (env: CloudflareBindings, id: string) =>
    env.ENVIRONMENT === "staging" ? `${id}--staging` : id;

const servedByGen = <T extends { sandboxID: string }>(
    env: Env["Bindings"],
    sandbox: T,
) =>
    env.SANDBOX_DOMAIN
        ? {
              ...sandbox,
              sandboxID: publicSandboxId(env, sandbox.sandboxID),
              domain: env.SANDBOX_DOMAIN,
          }
        : sandbox;

// Where the sandbox's provider serves `port`.
const providerOrigin = (
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
) =>
    `https://${sandboxHost(sandboxID, port, isAzureSandbox(sandboxID) ? azureDomain(env) : null)}`;

function e2b(env: CloudflareBindings, path: string, init: RequestInit = {}) {
    path = path.replace(
        /^(\/(?:v2\/)?sandboxes\/)([^/?]+)/,
        (_, prefix, id) => `${prefix}${rawSandboxId(env, id)}`,
    );
    if (isAzurePath(path)) return azureE2b(env, path, init);
    const headers = new Headers(init.headers);
    headers.set("x-api-key", env.E2B_API_KEY ?? "");
    return fetch(`${E2B_API}${path}`, { ...init, headers });
}

// Relays the caller's request with the team key in place of theirs.
async function forward(c: E2bContext, search = new URL(c.req.url).search) {
    const body = c.req.method === "GET" ? "" : await c.req.text();
    const response = await e2b(
        c.env,
        c.req.path.slice(E2B_PATH.length) + search,
        {
            method: c.req.method,
            ...(body && {
                headers: { "content-type": "application/json" },
                body,
            }),
        },
    );
    return relay(response);
}

// E2B answers 403 when it refuses our team, as when it blocks it, which
// says nothing about the caller. Passed on, it would read as the payer's own
// refusal and end every keep (keepSandboxes).
async function relay(response: Response) {
    if (response.status === 403) throw await upstreamError(response);
    return new Response(response.body, response);
}

// Reads the body as text, which Hono caches for forward() to send on.
async function readJson<T>(c: E2bContext): Promise<Partial<T>> {
    const text = await c.req.text();
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        throw new HTTPException(400, { message: "Invalid JSON body" });
    }
}

// A failed call of our own is never the caller's fault: their key was fine.
async function upstreamError(response: Response, operation = "request") {
    await response.body?.cancel().catch(() => {});
    return new HTTPException(502, {
        message: `E2B ${operation} failed (${response.status})`,
    });
}

async function getSandbox(
    env: CloudflareBindings,
    id: string,
): Promise<SandboxDetail | null> {
    const response = await e2b(env, `/sandboxes/${encodeURIComponent(id)}`);
    if (response.status === 404) return null;
    if (!response.ok) throw await upstreamError(response);
    return response.json<SandboxDetail>();
}

// The E2B team may be shared. Only provider metadata gets the prefix, never wallet IDs.
function sandboxOwner(c: E2bContext) {
    const id = c.var.auth.requireUser().id;
    return isIsolatedStaging(c.env) ? `dev-${id}` : id;
}

function localOwner(env: CloudflareBindings, sandbox: SandboxDetail) {
    const owner = sandbox.metadata?.[OWNER_KEY];
    if (!isIsolatedStaging(env)) return owner;
    return owner?.startsWith("dev-") ? owner.slice(4) : undefined;
}

// Every per-sandbox call reads the sandbox first: that proves ownership and
// gives the lease and size a charge needs.
async function ownedSandbox(
    c: E2bContext,
    keeper = false,
): Promise<SandboxDetail> {
    const id = c.req.param("id") ?? "";
    const sandbox = await getSandbox(c.env, id);
    if (!sandbox || sandbox.metadata?.[OWNER_KEY] !== sandboxOwner(c)) {
        throw new HTTPException(404, { message: `Sandbox ${id} not found` });
    }
    const apiKey = c.var.auth.apiKey;
    if (
        !keeper &&
        apiKey &&
        !hasAccountPermission(apiKey, "machines:all") &&
        sandbox.metadata?.[CREATOR_KEY_METADATA] !== apiKey.id
    ) {
        throw new HTTPException(404, { message: `Sandbox ${id} not found` });
    }
    return sandbox;
}

// As on an E2B team with a longer limit, a kept sandbox's `endAt` says when
// its timeout ends, not when the 10 minutes paid so far do.
async function showKeeps(env: CloudflareBindings, sandboxes: SandboxDetail[]) {
    const keeps = sandboxes.length
        ? await drizzle(env.DB)
              .select()
              .from(sandboxKeep)
              .where(
                  inArray(
                      sandboxKeep.sandboxId,
                      sandboxes.map((sandbox) => sandbox.sandboxID),
                  ),
              )
        : [];
    const byId = new Map(keeps.map((keep) => [keep.sandboxId, keep]));
    return sandboxes.map((found) => {
        // Gen resumes the sandbox, not E2B, which so reports it off.
        const sandbox =
            found.lifecycle && found.metadata?.[AUTO_RESUME_KEY]
                ? {
                      ...found,
                      lifecycle: { ...found.lifecycle, autoResume: true },
                  }
                : found;
        const keep = byId.get(sandbox.sandboxID);
        if (!keep) return sandbox;
        return {
            ...sandbox,
            ...(sandbox.state === "running" && {
                endAt: keep.until.toISOString(),
            }),
            ...(keep.idleTimeout && { idleTimeout: keep.idleTimeout }),
        };
    });
}

// E2B's concurrency limit is per team, so each user may hold only a few, on
// E2B and Azure together.
async function sandboxInventory(c: E2bContext, known: string[]) {
    const path = `/v2/sandboxes?${new URLSearchParams({
        metadata: `${OWNER_KEY}=${sandboxOwner(c)}`,
        state: "running",
        limit: String(MAX_RUNNING_PER_USER),
    })}`;
    const running: string[] = [];
    for (const response of await Promise.all([
        e2b(c.env, path),
        azureE2b(c.env, path),
    ])) {
        if (!response.ok) throw await upstreamError(response);
        running.push(
            ...(await response.json<SandboxDetail[]>()).map(
                (box) => box.sandboxID,
            ),
        );
    }
    // A provider's list may lag a start or pause. Confirm a missing listing by ID
    // before freeing the reservation for a paused or deleted sandbox.
    const stopped: string[] = [];
    await Promise.all(
        known
            .filter((id) => !running.includes(id))
            .map(async (id) => {
                const sandbox = await getSandbox(c.env, id);
                if (!sandbox || sandbox.state === "paused") stopped.push(id);
            }),
    );
    return { running, stopped };
}

const capacity = (c: E2bContext) =>
    c.env.SANDBOX_CAPACITY.getByName(c.var.auth.requireUser().id);

async function rollbackUnpaidSandbox(
    c: E2bContext,
    id: string,
    hold: WalletHold | undefined,
    operation: "create" | "resume",
) {
    // Cleanup failures belong in the logs. The caller receives the original error.
    await releaseFunds(c, hold);
    try {
        // A lost pause response can still mean the sandbox stopped.
        if (
            operation === "resume" &&
            (await getSandbox(c.env, id))?.state !== "running"
        )
            return;
        const removed = await e2b(
            c.env,
            `/sandboxes/${encodeURIComponent(id)}`,
            { method: "DELETE" },
        );
        if (!removed.ok && removed.status !== 404)
            throw await upstreamError(removed);
        await capacity(c).stopped(id);
        if (operation === "create") await setKeep(c, id, null);
    } catch {
        c.var.log.error("Cleanup failed after sandbox {operation} for {id}", {
            operation,
            id,
        });
    }
}

async function startWithCapacity(
    c: E2bContext,
    sandboxId: string | null,
    start: () => Promise<Response>,
) {
    const slots = capacity(c);
    // RPC transports ordinary Errors. Keep the provider's original HTTP
    // status in this request when the inventory lookup fails.
    let inventoryError: unknown;
    const ticket = await slots
        .reserve(sandboxId, async (known) => {
            try {
                return await sandboxInventory(c, known);
            } catch (error) {
                inventoryError = error;
                throw error;
            }
        })
        .catch((error) => {
            throw inventoryError ?? error;
        });
    if (!ticket) {
        recordRateLimitRefusal(c, "SANDBOX_CAPACITY");
        throw new HTTPException(429, {
            message: `At most ${MAX_RUNNING_PER_USER} sandboxes can run at once. Kill or pause one first.`,
        });
    }
    // A disconnected or uncertain provider start keeps its reservation.
    let response: Response;
    try {
        response = await start();
    } catch (error) {
        if (error instanceof HTTPException && error.status < 500)
            await slots.finish(ticket, null);
        throw error;
    }
    if (response.ok) {
        const id =
            sandboxId ??
            (await response.clone().json<CreatedSandbox>()).sandboxID;
        await slots.finish(ticket, id);
    } else if (response.status < 500) {
        await slots.finish(ticket, null);
    }
    return response;
}

type Lease = { cost: number; price: number; provider: SandboxProvider };

// What `seconds` of this sandbox costs us at its provider's rates, and what
// the caller pays.
function lease(sandbox: SandboxDetail, seconds: number): Lease {
    const provider = isAzureSandbox(sandbox.sandboxID) ? "azure" : "e2b";
    const cost = seconds * perSecond(SANDBOX_PROVIDERS[provider], sandbox);
    return {
        cost: roundPollenLedgerAmount(cost),
        price: roundPollenLedgerAmount(
            cost * SANDBOX_PROVIDERS[provider].share,
        ),
        provider,
    };
}

async function charge(
    c: E2bContext,
    { cost, price, provider }: Lease,
    startTime: Date,
    hold: WalletHold | undefined,
) {
    const deduction = await handleBalanceDeduction({
        db: drizzle(c.env.DB) as unknown as Parameters<
            typeof handleBalanceDeduction
        >[0]["db"],
        isBilledUsage: true,
        totalPrice: price,
        userId: c.var.auth.requireUser().id,
        apiKeyId: c.var.auth.apiKey?.id,
        apiKeyPollenBalance: c.var.auth.apiKey?.pollenBalance,
        byopClientKeyId: c.var.auth.apiKey?.byopClientKeyId,
        modelPaidOnly: requiresPaidBalance(false, Boolean(hold)),
        questPollenOnly: c.var.auth.apiKey?.questPollenOnly,
        walletHoldId: hold?.id,
    });
    if (price > 0 && !deduction.billedPrice) {
        throw new HTTPException(500, {
            message: "Sandbox lease charge failed",
        });
    }
    // Whatever the charge didn't settle goes back.
    await releaseFunds(c, hold);
    const paidBefore = paidBalanceBeforeCharge(deduction);
    const endTime = new Date();
    c.executionCtx.waitUntil(
        sendToTinybird(
            {
                id: crypto.randomUUID(),
                requestId: c.get("requestId"),
                requestPath: c.req.path,
                startTime,
                endTime,
                responseTime: endTime.getTime() - startTime.getTime(),
                responseStatus: 200,
                environment: c.env.ENVIRONMENT,
                eventType: "sandbox.lease",
                ...requestIdentity(c.var.auth),
                ...(deduction.payerBucket
                    ? payerBucketToMeter(deduction.payerBucket)
                    : {}),
                ...(paidBefore != null && {
                    balances: { "v1:meter:pack": paidBefore },
                }),
                modelRequested: "sandbox",
                resolvedModelRequested: "sandbox",
                modelUsed: "sandbox",
                modelProviderUsed: provider,
                fallbackUsed: false,
                isFinal: true,
                isBilledUsage: true,
                ...priceToEventParams(),
                ...usageToEventParams(),
                totalCost: cost,
                totalPrice: deduction.billedPrice,
                devPrice: price,
                markupRate: deduction.markup?.markupRate ?? 0,
            },
            c.env.TINYBIRD_INGEST_URL,
            c.env.TINYBIRD_INGEST_TOKEN,
            c.var.log,
        ),
    );
}

// Timeout and connect end the lease at now + timeout (connect never shortens
// a running sandbox's lease). The caller pays in advance for the seconds past
// the running sandbox's current lease. Pausing or shortening a lease gives up
// the rest of it: nothing is refunded.
async function extendLease(
    c: E2bContext,
    sandbox: SandboxDetail,
    timeout: unknown,
    idleTimeout?: number | null,
): Promise<Response> {
    const startTime = new Date();
    if (typeof timeout !== "number" || !(timeout >= 0)) {
        throw new HTTPException(400, {
            message: "timeout must be a number of seconds",
        });
    }
    const now = startTime.getTime();
    const paidUntil =
        sandbox.state === "running"
            ? Math.max(Date.parse(sandbox.endAt), now)
            : now;
    // E2B silently shortens a lease past the end of the run, so pay only up
    // to it; Azure's runs on to gen's next cron.
    const until = now + timeout * 1000;
    const endAt = isAzureSandbox(sandbox.sandboxID)
        ? azureLeaseEnd(until)
        : Math.min(until, runEnd(sandbox, now));
    const bill = lease(sandbox, Math.max(0, endAt - paidUntil) / 1000);
    const azure = isAzureSandbox(sandbox.sandboxID);
    if (azure && sandbox.state === "paused" && idleTimeout === undefined) {
        const keep = await drizzle(c.env.DB)
            .select({ idleTimeout: sandboxKeep.idleTimeout })
            .from(sandboxKeep)
            .where(
                and(
                    eq(sandboxKeep.sandboxId, sandbox.sandboxID),
                    gt(sandboxKeep.until, new Date(now)),
                ),
            )
            .get();
        idleTimeout = keep?.idleTimeout ?? null;
    }
    const hold =
        bill.price > 0 ? await requireAccountFunds(c, bill.price) : undefined;
    const response = await e2b(c.env, c.req.path.slice(E2B_PATH.length), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            timeout,
            // Azure stores the end it was billed for, not one it works out
            // later: a cron boundary passing in between would add 5 free minutes.
            ...(azure && { idleTimeout, endAt }),
        }),
    }).catch(async (error) => {
        await releaseFunds(c, hold);
        throw error;
    });
    if (response.status === 201 && sandbox.state === "running") {
        // A pause raced the ownership read. Undo the unexpected resume before
        // admitting it and pricing a fresh lease from the paused state.
        try {
            const pause = await e2b(
                c.env,
                `/sandboxes/${sandbox.sandboxID}/pause`,
                { method: "POST" },
            );
            if (!pause.ok) throw await upstreamError(pause, "pause");
        } catch (error) {
            await rollbackUnpaidSandbox(c, sandbox.sandboxID, hold, "resume");
            throw error;
        }
        await releaseFunds(c, hold);
        const paused = { ...sandbox, state: "paused" as const };
        return startWithCapacity(c, sandbox.sandboxID, () =>
            extendLease(c, paused, timeout, idleTimeout),
        );
    }
    if (response.ok && bill.price > 0) {
        try {
            await charge(c, bill, startTime, hold);
        } catch (error) {
            await releaseFunds(c, hold);
            // Undo only the unpaid time. Never delete an existing sandbox.
            const remaining = Math.ceil((paidUntil - Date.now()) / 1000);
            const pause = sandbox.state === "paused" || remaining <= 0;
            try {
                const restored = await e2b(
                    c.env,
                    `/sandboxes/${encodeURIComponent(sandbox.sandboxID)}/${pause ? "pause" : "timeout"}`,
                    pause
                        ? { method: "POST" }
                        : {
                              method: "POST",
                              headers: { "content-type": "application/json" },
                              body: JSON.stringify({
                                  timeout: remaining,
                                  ...(azure && { endAt: paidUntil }),
                              }),
                          },
                );
                if (!restored.ok) throw await upstreamError(restored);
                if (pause) await capacity(c).stopped(sandbox.sandboxID);
            } catch {
                c.var.log.error("Failed to restore sandbox lease for {id}", {
                    id: sandbox.sandboxID,
                });
            }
            throw error;
        }
    } else await releaseFunds(c, hold);
    return relay(response);
}

// When E2B ends the sandbox's run: 24 hours after it started, or from now for
// a resume, which starts a new run. Azure's runs never end.
function runEnd(sandbox: SandboxDetail, now: number) {
    if (isAzureSandbox(sandbox.sandboxID)) return Number.POSITIVE_INFINITY;
    const running = sandbox.state === "running";
    return (running ? Date.parse(sandbox.startedAt) : now) + MAX_RUN_MS;
}

// When a keep that `timeout` asks for ends, if it is longer than a lease.
function keepUntil(timeout: unknown): Date | null {
    return typeof timeout === "number" &&
        timeout > KEEP_LEASE_SECONDS &&
        timeout <= MAX_TIMEOUT_SECONDS
        ? new Date(Date.now() + timeout * 1000)
        : null;
}

// Opt-in for a kept sandbox: Azure suspends itself, and cron pauses E2B
// after `idleTimeout`
// seconds without activity and leaves the keep, so the next request to a
// shared port or connect resumes it. Without it, a keep runs until its
// timeout. It comes with the timeout that sets a keep; left out, a call keeps
// the keep's setting, as E2B's SDKs know nothing of it (undefined), and 0
// turns it off (null).
function idleTimeoutOf(idleTimeout: unknown, until: Date | null) {
    if (idleTimeout === undefined) return undefined;
    if (idleTimeout === 0) return null;
    if (!until) {
        throw new HTTPException(400, {
            message: `idleTimeout needs a timeout longer than ${KEEP_LEASE_SECONDS} seconds`,
        });
    }
    if (
        typeof idleTimeout !== "number" ||
        !Number.isInteger(idleTimeout) ||
        idleTimeout < CRON_SECONDS ||
        idleTimeout > MAX_TIMEOUT_SECONDS
    ) {
        throw new HTTPException(400, {
            message: `idleTimeout must be 0 or a whole number of seconds, at least ${CRON_SECONDS}`,
        });
    }
    return idleTimeout;
}

// A kept sandbox's lease: 10 minutes, or what is left of a longer one, which
// E2B's timeout would otherwise cut short. Rounded down, so it never bills a
// fraction of a second already paid.
function keepLease(sandbox: SandboxDetail) {
    const left =
        sandbox.state === "running"
            ? (Date.parse(sandbox.endAt) - Date.now()) / 1000
            : 0;
    return Math.max(KEEP_LEASE_SECONDS, Math.floor(left));
}

async function setKeep(
    c: E2bContext,
    sandboxId: string,
    until: Date | null,
    idleTimeout?: number | null,
) {
    const db = drizzle(c.env.DB);
    if (!until) {
        await db
            .delete(sandboxKeep)
            .where(eq(sandboxKeep.sandboxId, sandboxId));
        return;
    }
    // Without a key (the dashboard's session), the owner pays the renewals.
    // An undefined idleTimeout leaves the column as it is.
    const keep = {
        apiKeyId: c.var.auth.apiKey?.id ?? null,
        until,
        idleTimeout,
        activeAt: new Date(),
    };
    await db
        .insert(sandboxKeep)
        .values({ sandboxId, ...keep })
        .onConflictDoUpdate({ target: sandboxKeep.sandboxId, set: keep });
}

// ponytail: a per-isolate throttle, so a busy sandbox writes its activity to
// D1 about once a minute per isolate, well inside the shortest idle timeout.
const noted = new Map<string, number>();

// Records activity on a kept sandbox, for its idle timeout.
async function noteActivity(env: CloudflareBindings, sandboxID: string) {
    const now = Date.now();
    if (now - (noted.get(sandboxID) ?? 0) < 60_000) return;
    await drizzle(env.DB)
        .update(sandboxKeep)
        .set({ activeAt: new Date(now) })
        .where(eq(sandboxKeep.sandboxId, sandboxID));
    noted.set(sandboxID, now);
}

// A failed activity write must not hide work whose lease has already been paid.
function noteRequestActivity(
    env: CloudflareBindings,
    ctx: Pick<ExecutionContext, "waitUntil">,
    sandboxID: string,
) {
    ctx.waitUntil(
        noteActivity(env, sandboxID).catch(async () => {
            await ensureConfigured({
                level: env.LOG_LEVEL || "debug",
                format: env.LOG_FORMAT || "text",
            });
            getLogger(["gen", "sandbox-activity"]).warn(
                "Recording activity for sandbox {sandboxID} failed",
                { sandboxID },
            );
        }),
    );
}

// Writes polli's login into a new sandbox: a key of its own, created with the
// caller's key through enter's key API, as `polli harness ... on` creates one.
// envd, the agent in every sandbox, writes the file as `user`. A key can only
// give a key what it has, so the box key gets the polli permissions the caller
// has, and from a caller with a budget a budget of 0: the box's rent is billed
// to the caller's budget, so the caller keeps all of it. Returns what the
// caller must do then to fund the box key.
async function logIn(c: E2bContext, sandbox: CreatedSandbox) {
    const callerKey = c.var.auth.apiKey;
    const budgeted = typeof callerKey?.pollenBalance === "number";
    const created = await c.env.ENTER.fetch(
        `${isIsolatedStaging(c.env) ? STAGING_WORKERS.enter : PUBLIC_URLS.enter.production}/api/account/keys`,
        {
            method: "POST",
            headers: {
                "authorization": `Bearer ${extractApiKey(c.req.raw)}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                name: `polli-sandbox-${sandbox.sandboxID}`,
                type: "secret",
                accountPermissions: callerKey
                    ? POLLI_PERMISSIONS.filter((permission) =>
                          callerKey.permissions?.account?.includes(permission),
                      )
                    : POLLI_PERMISSIONS,
                ...(budgeted && { pollenBudget: 0 }),
            }),
        },
    );
    if (!created.ok) {
        await created.body?.cancel().catch(() => {});
        throw new Error(`Key creation returned ${created.status}`);
    }
    const { key, id } = await created.json<{ key: string; id: string }>();
    // polli keeps a staging login apart from a production one.
    const file =
        c.env.ENVIRONMENT === "production"
            ? "credentials.json"
            : "credentials.isolated-staging.json";
    const form = new FormData();
    form.append(
        "file",
        new Blob([JSON.stringify({ apiKey: key, keyType: "sk" })]),
        file,
    );
    const query = new URLSearchParams({
        path: `/home/user/.pollinations/${file}`,
        username: "user",
    });
    const response = await fetch(
        `https://${sandboxHost(sandbox.sandboxID, 49983, sandbox.domain)}/files?${query}`,
        {
            method: "POST",
            headers: { "x-access-token": sandbox.envdAccessToken ?? "" },
            body: form,
        },
    );
    if (!response.ok) throw await upstreamError(response);
    if (!budgeted) return undefined;
    return `This sandbox's polli login has a budget of $0, because the key that created the sandbox has a budget. Give the login a budget at ${fixLink(c, "/edit-key", { id, ref: "sandbox_key_budget" })}.`;
}

async function ownerOnly(c: E2bContext, keeper = false) {
    await ownedSandbox(c, keeper);
    return forward(c);
}

async function requireSandboxAccess(c: E2bContext, next: Next) {
    if (!c.env.E2B_API_KEY) {
        throw new HTTPException(503, {
            message: "Sandboxes are not configured",
        });
    }
    c.var.auth.requireUser();
    requireAccountPermission(c, "machines");
    await next();
}

// readJson and forward buffer the body into the shared isolate, so cap it.
// The largest real body is a create with envVars; 8 MiB leaves room for a
// full process environment even after JSON escaping.
const sandboxBodyLimit = bodyLimit({
    maxSize: 8 * 1024 * 1024,
    onError: () => {
        throw new HTTPException(413, {
            message: "Request body exceeds the 8 MiB limit",
        });
    },
});

// E2B's API under a Pollinations key: a caller's own, or for the keeper the
// key that set a kept sandbox's timeout. The keeper's own renewals and pauses
// leave the keep as it is.
const sandboxApi = (keeper: boolean, ...authenticate: MiddlewareHandler[]) =>
    new Hono<Env>()
        .use(
            "*",
            ...authenticate,
            requireSandboxAccess,
            sandboxBodyLimit,
            settleAfterDisconnect,
        )
        // E2B's CLI still creates and connects through the deprecated v1 paths,
        // which take the same bodies as v2.
        .post("/sandboxes", sandboxDocs.createV1)
        .post("/v2/sandboxes", sandboxDocs.create)
        .on("POST", ["/sandboxes", "/v2/sandboxes"], async (c) => {
            const startTime = new Date();
            const { idleTimeout, autoResume, ...body } =
                await readJson<NewSandbox>(c);
            if (body.iam || body.volumeMounts?.length) {
                throw new HTTPException(400, {
                    message: "iam and volumeMounts are not supported.",
                });
            }
            const template = sandboxTemplate(body.templateID);
            const azure = template?.provider === "azure";
            const resumes = autoResume?.enabled === true;
            if (
                resumes &&
                (azure ||
                    body.autoPause === false ||
                    body.autoPauseMemory === false)
            ) {
                throw new HTTPException(400, {
                    message:
                        "autoResume needs an E2B template and auto-pause that keeps memory.",
                });
            }
            const {
                [AUTO_RESUME_KEY]: _autoResume,
                [CREATOR_KEY_METADATA]: _creatorKey,
                ...metadata
            } = body.metadata ?? {};
            const owner = sandboxOwner(c);
            const until = keepUntil(body.timeout);
            const idle = idleTimeoutOf(idleTimeout, until);
            // An empty wallet cannot pay for any lease.
            await requireAccountFunds(c, 0);

            const upstream = azure ? azureE2b : e2b;
            const response = await startWithCapacity(c, null, () =>
                upstream(c.env, c.req.path.slice(E2B_PATH.length), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        ...body,
                        ...(template &&
                            isIsolatedStaging(c.env) && {
                                envVars: {
                                    ...body.envVars,
                                    POLLINATIONS_ENV: "isolated-staging",
                                    POLLINATIONS_ENTER_URL:
                                        STAGING_WORKERS.enter,
                                    POLLINATIONS_BASE_URL: STAGING_WORKERS.gen,
                                    POLLINATIONS_MEDIA_URL:
                                        STAGING_WORKERS.media,
                                },
                            }),
                        ...(azure && { idleTimeout: idle }),
                        // A lease that runs out pauses the sandbox, as polli and
                        // the dashboard ask; E2B's SDKs omit this unless told
                        // `lifecycle.onTimeout`, and E2B then kills it.
                        autoPause: body.autoPause ?? true,
                        ...(until && { timeout: KEEP_LEASE_SECONDS }),
                        // Otherwise envd lets anyone who knows the sandbox ID run
                        // commands and read files in it.
                        secure: true,
                        metadata: {
                            ...metadata,
                            [OWNER_KEY]: owner,
                            ...(c.var.auth.apiKey?.id && {
                                [CREATOR_KEY_METADATA]: c.var.auth.apiKey.id,
                            }),
                            ...(resumes && {
                                [AUTO_RESUME_KEY]:
                                    c.var.auth.apiKey?.id ?? owner,
                            }),
                        },
                    }),
                }),
            );
            if (!response.ok) return new Response(response.body, response);
            const created = await response.json<CreatedSandbox>();

            // The template sets the size, so the price is known only now.
            let hold: WalletHold | undefined;
            try {
                const sandbox = await getSandbox(c.env, created.sandboxID);
                if (!sandbox) {
                    throw new HTTPException(502, {
                        message: `Sandbox ${created.sandboxID} vanished after create`,
                    });
                }
                const bill = lease(
                    sandbox,
                    (Date.parse(sandbox.endAt) -
                        Date.parse(sandbox.startedAt)) /
                        1000,
                );
                hold = await requireAccountFunds(c, bill.price);
                if (until) await setKeep(c, created.sandboxID, until, idle);
                await charge(c, bill, startTime, hold);
            } catch (error) {
                await rollbackUnpaidSandbox(
                    c,
                    created.sandboxID,
                    hold,
                    "create",
                );
                throw error;
            }
            // Pollinations templates come logged in to polli.
            let notice: string | undefined;
            if (template) {
                try {
                    notice = await logIn(c, created);
                } catch {
                    // The sandbox still works; `polli auth login` in it logs in.
                    c.var.log.error("Sandbox login failed");
                }
            }
            return c.json({ ...servedByGen(c.env, created), notice }, 201);
        })
        .get("/v2/sandboxes", sandboxDocs.list, async (c) => {
            // Listing is scoped to the caller's sandboxes, whatever they filter.
            const url = new URL(c.req.url);
            const metadata = new URLSearchParams(
                url.searchParams.get("metadata") ?? "",
            );
            metadata.set(OWNER_KEY, sandboxOwner(c));
            const callerKey = c.var.auth.apiKey;
            const scopedKeyId =
                !keeper &&
                callerKey &&
                !hasAccountPermission(callerKey, "machines:all")
                    ? callerKey.id
                    : null;
            if (scopedKeyId) {
                metadata.set(CREATOR_KEY_METADATA, scopedKeyId);
            }
            url.searchParams.set("metadata", metadata.toString());
            // Azure's sandboxes come with the first page.
            const [response, azure] = await Promise.all([
                forward(c, url.search),
                url.searchParams.has("nextToken")
                    ? null
                    : azureE2b(c.env, `/v2/sandboxes${url.search}`),
            ]);
            if (!response.ok) return response;
            if (azure && !azure.ok) throw await upstreamError(azure);
            const allSandboxes = [
                ...(await response.json<SandboxDetail[]>()),
                ...(azure ? await azure.json<SandboxDetail[]>() : []),
            ];
            const sandboxes = scopedKeyId
                ? allSandboxes.filter(
                      (s) => s.metadata?.[CREATOR_KEY_METADATA] === scopedKeyId,
                  )
                : allSandboxes;
            const headers = new Headers(response.headers);
            headers.delete("content-length");
            const shown = await showKeeps(c.env, sandboxes);
            return new Response(
                JSON.stringify(shown.map((found) => servedByGen(c.env, found))),
                { status: response.status, headers },
            );
        })
        .get("/sandboxes/:id", sandboxDocs.get, async (c) => {
            const [sandbox] = await showKeeps(c.env, [
                await ownedSandbox(c, keeper),
            ]);
            return c.json(servedByGen(c.env, sandbox));
        })
        .delete("/sandboxes/:id", sandboxDocs.delete, async (c) => {
            const response = await ownerOnly(c, keeper);
            if (response.ok)
                await capacity(c).stopped(
                    rawSandboxId(c.env, c.req.param("id")),
                );
            return response;
        })
        .get("/sandboxes/:id/metrics", sandboxDocs.metrics, (c) =>
            ownerOnly(c, keeper),
        )
        // `e2b sandbox logs` reads this deprecated v1 path.
        .get("/sandboxes/:id/logs", sandboxDocs.logs, (c) =>
            ownerOnly(c, keeper),
        )
        // A pause ends a keep, as E2B's timeout would; a timeout or connect
        // longer than 10 minutes starts it again.
        .post("/sandboxes/:id/pause", sandboxDocs.pause, async (c) => {
            const response = await ownerOnly(c, keeper);
            if (response.ok)
                await capacity(c).stopped(
                    rawSandboxId(c.env, c.req.param("id")),
                );
            if (response.ok && !keeper) {
                await setKeep(c, rawSandboxId(c.env, c.req.param("id")), null);
            }
            return response;
        })
        .put("/sandboxes/:id/network", sandboxDocs.network, (c) =>
            ownerOnly(c, keeper),
        )
        // Like E2B's, a new timeout replaces the old one, kept or not.
        .post("/sandboxes/:id/timeout", sandboxDocs.timeout, async (c) => {
            const sandbox = await ownedSandbox(c, keeper);
            const { timeout, idleTimeout } = await readJson<{
                timeout: number;
                idleTimeout: number;
            }>(c);
            const until = keepUntil(timeout);
            const idle = idleTimeoutOf(idleTimeout, until);
            const response = await extendLease(
                c,
                sandbox,
                until ? keepLease(sandbox) : timeout,
                !keeper && !until && idle === undefined ? null : idle,
            );
            if (response.ok && !keeper) {
                await setKeep(c, sandbox.sandboxID, until, idle);
            }
            return response;
        })
        .post("/sandboxes/:id/connect", sandboxDocs.connectV1)
        .post("/v2/sandboxes/:id/connect", sandboxDocs.connect)
        .on(
            "POST",
            ["/sandboxes/:id/connect", "/v2/sandboxes/:id/connect"],
            async (c) => {
                const sandbox = await ownedSandbox(c, keeper);
                const paused = sandbox.state === "paused";
                if (paused && !keeper) {
                    await limit(
                        c,
                        "ACTION_RATE_LIMITER",
                        `sandbox-resume:user:${c.var.auth.requireUser().id}`,
                        60,
                    );
                }
                const { timeout, idleTimeout } = await readJson<{
                    timeout: number;
                    idleTimeout: number;
                }>(c);
                const until = keepUntil(timeout);
                const idle = idleTimeoutOf(idleTimeout, until);
                const connect = () =>
                    extendLease(
                        c,
                        sandbox,
                        until
                            ? keepLease(sandbox)
                            : (timeout ?? DEFAULT_TIMEOUT_SECONDS),
                        idle,
                    );
                const response = paused
                    ? await startWithCapacity(c, sandbox.sandboxID, connect)
                    : await connect();
                // A running connect never ends a keep. A paused sandbox
                // explicitly resuming as Fixed starts a new, finite lease.
                if (!response.ok) return response;
                if (
                    until ||
                    ((paused || response.status === 201) && idle === null)
                ) {
                    await setKeep(c, sandbox.sandboxID, until, idle);
                } else if (idle === null) {
                    await drizzle(c.env.DB)
                        .update(sandboxKeep)
                        .set({ idleTimeout: null })
                        .where(eq(sandboxKeep.sandboxId, sandbox.sandboxID));
                } else if (!keeper) {
                    noteRequestActivity(
                        c.env,
                        c.executionCtx,
                        sandbox.sandboxID,
                    );
                }
                const connected = await response.json<CreatedSandbox>();
                return c.json(
                    servedByGen(c.env, connected),
                    response.status as ContentfulStatusCode,
                );
            },
        )
        // Not E2B's: a port at https://<port>-<id>.pollinations.app then takes
        // only requests that carry the share's secret, and one wakes the
        // sandbox. Like a keep, the key that shares it pays the wakes, or the
        // owner when the dashboard shared it.
        .put("/sandboxes/:id/ports/:port", sandboxDocs.sharePort, async (c) => {
            const domain = c.env.SANDBOX_DOMAIN;
            if (!domain) {
                throw new HTTPException(503, {
                    message: "Sandbox ports are not configured",
                });
            }
            const { sandboxID } = await ownedSandbox(c, keeper);
            const port = sharedPort(c.req.param("port"));
            const azure = isAzureSandbox(sandboxID);
            if (azure && port === SSH_PORT) {
                throw new HTTPException(400, {
                    message: `Azure's SSH port ${SSH_PORT} can't be shared.`,
                });
            }
            if (port === ENVD_PORT) {
                throw new HTTPException(400, {
                    message: `envd's port ${ENVD_PORT} checks its own token and can't be shared.`,
                });
            }
            const {
                secret,
                header = PORT_SECRET_HEADER,
                discordPublicKey,
            } = await readJson<{
                secret: string;
                header: string;
                discordPublicKey: string;
            }>(c);
            if (discordPublicKey !== undefined) {
                if (
                    !azure ||
                    typeof discordPublicKey !== "string" ||
                    !/^[a-f0-9]{64}$/i.test(discordPublicKey) ||
                    secret !== undefined
                ) {
                    throw new HTTPException(400, {
                        message:
                            "Discord webhooks need an Azure sandbox and the Discord application's 64-character public key.",
                    });
                }
            } else if (
                typeof secret !== "string" ||
                !/^[\x21-\x7e]{16,256}$/.test(secret) ||
                typeof header !== "string" ||
                !/^x-[a-z0-9-]{1,100}$/i.test(header)
            ) {
                throw new HTTPException(400, {
                    message: `A shared port needs a secret of 16 to 256 visible ASCII characters, and optionally the X- header that carries it (${PORT_SECRET_HEADER} if not given).`,
                });
            }
            const share = {
                apiKeyId: c.var.auth.apiKey?.id ?? null,
                header:
                    typeof header === "string"
                        ? header.toLowerCase()
                        : PORT_SECRET_HEADER,
                secretHash: secret === undefined ? "" : await sha256(secret),
                discordPublicKey: discordPublicKey?.toLowerCase() ?? null,
            };
            if (azure) await protectAzurePort(c.env, sandboxID, port);
            const key = `${port}-${sandboxID}`;
            wokenPorts.delete(key);
            await drizzle(c.env.DB)
                .insert(sandboxPort)
                .values({ sandboxId: sandboxID, port, ...share })
                .onConflictDoUpdate({
                    target: [sandboxPort.sandboxId, sandboxPort.port],
                    set: share,
                });
            portShares.delete(key);
            return c.json({
                url: `https://${port}-${publicSandboxId(c.env, sandboxID)}.${domain}`,
            });
        })
        .delete(
            "/sandboxes/:id/ports/:port",
            sandboxDocs.unsharePort,
            async (c) => {
                const { sandboxID } = await ownedSandbox(c, keeper);
                const port = sharedPort(c.req.param("port"));
                if (
                    isAzureSandbox(sandboxID) &&
                    (await findSharedPort(c.env, sandboxID, port))
                ) {
                    await removeAzurePort(c.env, sandboxID, port);
                }
                await unsharePort(c.env, sandboxID, port);
                return c.body(null, 204);
            },
        )
        // Everything else (templates, snapshots, forks, volumes, secrets,
        // webhooks, ...) stays closed until someone reviews how it is billed.
        .all("*", () => {
            throw new HTTPException(403, {
                message:
                    "This E2B endpoint is not available through Pollinations.",
            });
        })
        // E2B's SDKs read `message` from the top level of an error body.
        .onError(async (error, c) => {
            const response = await handleError(error, c);
            const { error: details } = await response.json<{
                error: { message: string };
            }>();
            return c.json(
                {
                    code: response.status,
                    message: details.message,
                    ...(error instanceof PaymentRequiredError && {
                        reason: error.errorCode,
                        fixUrl: error.fixUrl,
                    }),
                },
                response.status as ContentfulStatusCode,
            );
        });

export const e2bRoutes = new Hono<Env>()
    // Not E2B's: the fixed rates callers pay, public so the docs, the
    // dashboard and Polli can show prices before anyone signs in.
    .get("/pricing", sandboxDocs.pricing, (c) =>
        c.json({
            maxRunning: MAX_RUNNING_PER_USER,
            // Other E2B templates' rates.
            ...callerRates("e2b"),
            // Azure's only once they can start.
            templates: Object.fromEntries(
                SANDBOX_TEMPLATES.filter(
                    ({ provider }) =>
                        provider === "e2b" || azureConfigured(c.env),
                ).map(({ id, ...template }) => [
                    id,
                    { ...template, ...callerRates(template.provider) },
                ]),
            ),
        }),
    )
    // Rate-limited like the port hosts, which serve the same envd.
    .use("/sandbox/*", edgeRateLimit)
    .all("/sandbox/*", (c) =>
        proxyEnvd(c, `${E2B_PATH}/sandbox`, async (id) => {
            const gate = await unknownSandboxGate(c.env, c.executionCtx, id);
            if (gate.refused) {
                recordRateLimitRefusal(c, "UNKNOWN_SANDBOX_RATE_LIMITER");
                throw new HTTPException(429, {
                    message: tooManyUnknownSandboxes,
                });
            }
            const ours = (await madeByGen(c.env, id)) !== null;
            if (ours) gate.served();
            else await gate.unknown();
            return ours;
        }),
    )
    .on(
        "POST",
        ["/sandboxes", "/v2/sandboxes"],
        actionRateLimit("sandbox-create"),
    )
    .route(
        "/",
        sandboxApi(false, edgeRateLimit, auth({ allowSessionToken: true })),
    );

// Read again for every renewal, so deleting the key, letting it expire,
// removing its machines permission or banning the account ends them. A keep
// set from the dashboard has no key: its owner pays, until banned. A failed
// read throws, so the keep is tried again next time.
async function loadPayer(
    env: CloudflareBindings,
    apiKeyId: string | null,
    ownerId = "",
): Promise<GenerationAuthSnapshot | null> {
    if (!apiKeyId) {
        const owner = await drizzle(env.DB)
            .select()
            .from(user)
            .where(eq(user.id, ownerId))
            .get();
        if (!owner || isUserBanned(owner)) return null;
        try {
            assertStagingAccess(env, owner);
        } catch (error) {
            if (error instanceof StagingAccessDeniedError) return null;
            throw error;
        }
        return { user: { id: owner.id, tier: owner.tier } };
    }
    const result = await loadActiveApiKeyAuthResult({
        apiKeyId,
        rawApiKey: "",
        env,
    }).catch((error) => {
        // Any other error, such as a database timeout, is tried again later
        // rather than ending a keep or a port share.
        if (
            error instanceof BannedAccountError ||
            error instanceof StagingAccessDeniedError ||
            // An App Key never pays.
            error instanceof HTTPException
        ) {
            return null;
        }
        throw error;
    });
    if (!result?.user) return null;
    const { rawKey: _rawKey, ...apiKey } = result.apiKey;
    return { user: { id: result.user.id, tier: result.user.tier }, apiKey };
}

// This API as `payer`, for the cron and port wakes: every call is checked and
// charged like the payer's own.
function payerApi(
    env: CloudflareBindings,
    ctx: Pick<ExecutionContext, "waitUntil">,
    payer: GenerationAuthSnapshot,
) {
    const api = new Hono<Env>()
        .use("*", requestId())
        .use("*", logger)
        .route(E2B_PATH, sandboxApi(true, authFromSnapshot(payer)));
    return (sandboxID: string, action: string, body = {}) =>
        api.fetch(
            new Request(
                `${PUBLIC_URLS.gen.production}${E2B_PATH}/sandboxes/${sandboxID}/${action}`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                },
            ),
            env,
            {
                waitUntil: (promise) => ctx.waitUntil(promise),
                passThroughOnException() {},
                props: {},
            },
        );
}

function sharedPort(value: string) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HTTPException(400, { message: `Invalid port ${value}` });
    }
    return port;
}

const sha256 = async (text: string) =>
    bytesToHex(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    );

export type SharedPort = typeof sandboxPort.$inferSelect;

type WokenPort = { origin: string; token?: string; until: number };

// ponytail: a per-isolate cache of paid leases, so requests inside one make no
// enter or E2B call. Wakes run one at a time in the sandbox's AzurePortWake
// Durable Object, so simultaneous first requests to a paused sandbox buy one
// lease.
const wokenPorts = new Map<string, WokenPort>();

// A port page reads its share, or its absence, from D1 at most once per
// SHARE_CACHE_MS in each isolate. Sharing or unsharing updates the isolate
// that handles it at once; other isolates, and a read already in flight here,
// keep the old share, its secret and payer, for up to SHARE_CACHE_MS. The
// Discord delivery path reads D1 itself, uncached.
const SHARE_CACHE_MS = 30_000;
const portShares = new Map<
    string,
    { share: SharedPort | undefined; until: number }
>();

async function cachedSharedPort(
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
) {
    const key = `${port}-${sandboxID}`;
    const known = portShares.get(key);
    if (known && known.until > Date.now()) return known.share;
    const until = Date.now() + SHARE_CACHE_MS;
    // A Discord interaction must be answered within 3 s, so a refused
    // lookup fails at once instead of waiting to retry.
    const share = await withoutD1Retry(
        async () => await findSharedPort(env, sandboxID, port),
    );
    if (portShares.size > 10_000) portShares.clear();
    portShares.set(key, { share, until });
    return share;
}

export function findSharedPort(
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
) {
    return drizzle(env.DB)
        .select()
        .from(sandboxPort)
        .where(
            and(
                eq(sandboxPort.sandboxId, sandboxID),
                eq(sandboxPort.port, port),
            ),
        )
        .get();
}

async function unsharePort(
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
    // Only the share this payer made; any share when left out.
    apiKeyId?: string | null,
) {
    const key = `${port}-${sandboxID}`;
    wokenPorts.delete(key);
    await drizzle(env.DB)
        .delete(sandboxPort)
        .where(
            and(
                eq(sandboxPort.sandboxId, sandboxID),
                eq(sandboxPort.port, port),
                apiKeyId === undefined
                    ? undefined
                    : apiKeyId === null
                      ? isNull(sandboxPort.apiKeyId)
                      : eq(sandboxPort.apiKeyId, apiKeyId),
            ),
        );
    portShares.delete(key);
}

const portRefusal = (status: number, message: string) =>
    new Response(`${message}\n`, {
        status,
        headers: { "content-type": "text/plain; charset=utf-8" },
    });

const notShared = () => portRefusal(404, "No sandbox port is shared here.");

const PORT_MEMO_ORIGIN = "https://sandbox-ports.internal";
const SERVED_MEMO_REFRESH_MS = 10 * 60_000;
const portMemo = (seconds: number, body: string | null = null) =>
    new Response(body, {
        headers: { "Cache-Control": `max-age=${seconds}` },
    });

const tooManyUnknownSandboxes =
    "Too many requests for unknown sandboxes. Try again in a minute.";

// Anyone can name a sandbox ID, and asking whose it is can cost D1 a lookup.
// Once unknown IDs pass UNKNOWN_SANDBOX_RATE_LIMITER at a location, only
// sandboxes served there within the hour are looked up for a minute; the
// rest are `refused` before D1. A sandbox in use keeps its hour renewed.
async function unknownSandboxGate(
    env: CloudflareBindings,
    ctx: Pick<ExecutionContext, "waitUntil">,
    sandboxID: string,
) {
    const cache = await caches.open("sandbox-ports");
    const served = new Request(`${PORT_MEMO_ORIGIN}/served/${sandboxID}`);
    const flood = new Request(`${PORT_MEMO_ORIGIN}/unknown-flood`);
    const memo = await cache.match(served);
    const servedAt = memo ? Number(await memo.text()) : 0;
    return {
        refused: !memo && Boolean(await cache.match(flood)),
        async unknown() {
            const count = await env.UNKNOWN_SANDBOX_RATE_LIMITER?.limit({
                key: "all",
            });
            if (count && !count.success) {
                ctx.waitUntil(cache.put(flood, portMemo(60)));
            }
        },
        served() {
            if (Date.now() - servedAt < SERVED_MEMO_REFRESH_MS) return;
            ctx.waitUntil(
                cache.put(
                    served,
                    // Outlives the refresh interval, so a sandbox stays
                    // known for a full hour after its last visit.
                    portMemo(
                        3600 + SERVED_MEMO_REFRESH_MS / 1000,
                        String(Date.now()),
                    ),
                ),
            );
        },
    };
}

type GensSandbox = { owner: string; autoResume?: string };

// ponytail: per isolate, gen's sandboxes, with their owner and auto-resume
// payer, so their hosts serve only gen's sandboxes and only an isolate's first
// request reads the provider. Metadata never changes, so a sandbox found
// holds; a no is read again after a minute, for a sandbox still being made.
// Cleared whole when it grows large.
const gensSandboxes = new Map<
    string,
    { sandbox: GensSandbox | null; until: number }
>();

async function madeByGen(
    env: CloudflareBindings,
    sandboxID: string,
): Promise<GensSandbox | null> {
    const known = gensSandboxes.get(sandboxID);
    if (known && known.until > Date.now()) return known.sandbox;
    const metadata = (await getSandbox(env, sandboxID))?.metadata;
    const owner = metadata?.[OWNER_KEY];
    const sandbox = owner
        ? { owner, autoResume: metadata[AUTO_RESUME_KEY] }
        : null;
    if (gensSandboxes.size > 10_000) gensSandboxes.clear();
    gensSandboxes.set(sandboxID, {
        sandbox,
        until: sandbox ? Number.POSITIVE_INFINITY : Date.now() + 60_000,
    });
    return sandbox;
}

const notGens = () => portRefusal(404, "No Pollinations sandbox has this ID.");

// The sandbox and port a host like 8080-<sandbox id>.pollinations.app names.
// Site names start with a letter, so no site can take such a host.
export function sandboxPortHost(env: Env["Bindings"], hostname: string) {
    const suffix = `.${env.SANDBOX_DOMAIN}`;
    if (!env.SANDBOX_DOMAIN || !hostname.endsWith(suffix)) return null;
    const match = hostname.slice(0, -suffix.length).match(/^(\d{1,5})-(.+)$/);
    const port = Number(match?.[1]);
    const publicID = match?.[2] ?? "";
    if (env.ENVIRONMENT === "staging" && !publicID.endsWith("--staging")) {
        return null;
    }
    const sandboxID = rawSandboxId(env, publicID);
    return port >= 1 &&
        port <= 65535 &&
        (/^[a-z0-9]+$/.test(sandboxID) || isAzureSandbox(sandboxID))
        ? { port, sandboxID }
        : null;
}

// What a wake needs: the port, and the key that pays (null for the owner).
export type PortWake = Pick<SharedPort, "sandboxId" | "port" | "apiKeyId">;

// Wakes a shared port's sandbox with a connect as the port's payer, so the
// lease is paid in advance and capped like the payer's own connect.
export async function wakePort(
    env: CloudflareBindings,
    ctx: Pick<ExecutionContext, "waitUntil">,
    { sandboxId: sandboxID, port, apiKeyId }: PortWake,
    coordinateWake?: () => PromiseLike<WokenPort | Response>,
): Promise<WokenPort | Response> {
    // A port of a sandbox that is gone, or whose payer is, stops being shared.
    const sandbox = await getSandbox(env, sandboxID);
    const now = Date.now();
    const paidUntil =
        sandbox?.state === "running" ? Date.parse(sandbox.endAt) : 0;
    const origin = providerOrigin(env, sandboxID, port);
    const azure = isAzureSandbox(sandboxID);
    const payer = sandbox
        ? await loadPayer(env, apiKeyId, sandbox.metadata?.[OWNER_KEY])
        : null;
    if (
        !sandbox ||
        !payer ||
        (azure && !hasAccountPermission(payer.apiKey, "machines"))
    ) {
        // A cached share may be older than D1's: a reshare by another payer stays.
        await unsharePort(env, sandboxID, port, apiKeyId);
        return notShared();
    }
    if (azure && paidUntil - now >= WAKE_MARGIN_MS) {
        return { origin, until: paidUntil };
    }
    // Only the operation that can renew or resume a lease needs coordination.
    // The Durable Object rechecks state and payer under its wake lock.
    if (coordinateWake) return coordinateWake();
    // Connect cannot shorten a running lease. Its minimum timeout gets a
    // traffic token without buying more time, with the renewal margin left
    // for the provider calls rather than copying a stale remaining duration.
    let timeout =
        paidUntil - now >= WAKE_MARGIN_MS ? 1 : DEFAULT_TIMEOUT_SECONDS;
    const connect = payerApi(env, ctx, payer);
    let response = await connect(sandboxID, "connect", {
        timeout,
    });
    const resumed = response.status === 201;
    // The keeper may pause between the two provider reads. A token-only
    // connect that resumed it needs a full lease before forwarding work.
    if (timeout === 1 && resumed) {
        await response.body?.cancel();
        timeout = DEFAULT_TIMEOUT_SECONDS;
        response = await connect(sandboxID, "connect", { timeout });
    }
    if (!response.ok) {
        // The shared port visitor can wake the sandbox using the owner's funds.
        // Only the owner should receive the billing details and recovery links.
        await response.body?.cancel();
        return portRefusal(
            response.status,
            "This sandbox couldn't start. Contact its owner.",
        );
    }
    const connected = await response.json<CreatedSandbox>();
    return {
        origin,
        token: connected.trafficAccessToken ?? undefined,
        // Connect never shortens a running sandbox's lease.
        until: Math.max(now + timeout * 1000, resumed ? 0 : paidUntil),
    };
}

/**
 * Serves a sandbox port at its own host. A shared port takes only requests
 * that carry the share's secret: one to a paused sandbox resumes it first, and
 * one to a sandbox whose lease ends within a minute extends it, both paid by
 * the port's payer, and each is activity for an idle timeout. Any other port
 * is served as its provider's own host serves it, resuming the sandbox only
 * if it was created with `autoResume` (sendResuming). Everything, WebSocket
 * upgrades and streamed bodies included, passes through unchanged.
 */
export const servePort = (
    request: Request,
    env: CloudflareBindings,
    ctx: ExecutionContext,
    target: { port: number; sandboxID: string },
) =>
    // It runs outside Hono, so nothing else turns an error into a response.
    forwardPort(request, env, ctx, target).catch(async () => {
        await ensureConfigured({
            level: env.LOG_LEVEL || "debug",
            format: env.LOG_FORMAT || "text",
        });
        getLogger(["gen", "sandbox-port"]).error(
            "Serving port {port} of sandbox {sandboxID} failed",
            target,
        );
        return portRefusal(502, "This sandbox could not be reached.");
    });

// Sends the request on to `origin` as it came.
function send(
    request: Request,
    origin: string,
    token?: string,
    body = request.body,
) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete("host");
    if (token) headers.set("e2b-traffic-access-token", token);
    return fetch(`${origin}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body,
        redirect: "manual",
    });
}

// envd authenticates protected calls and file signatures itself. Public
// health checks and CORS probes cannot keep a sandbox awake, even with a token.
function authenticatedEnvdActivity(request: Request, response: Response) {
    if (!response.ok || request.method === "OPTIONS") return false;
    const url = new URL(request.url);
    let path: string;
    try {
        path = decodeURIComponent(url.pathname).replace(/\/+$/, "");
    } catch {
        return false;
    }
    return (
        path !== "/health" &&
        path !== "/init" &&
        Boolean(
            request.headers.get("x-access-token")?.trim() ||
                (path === "/files" &&
                    url.searchParams.get("signature")?.trim()),
        )
    );
}

// A bodiless request, or a copy of a small body (a webhook's), to send again.
function replayable(request: Request) {
    if (request.body === null) return request;
    const length = request.headers.get("content-length");
    return length !== null && Number(length) <= 1_000_000
        ? request.clone()
        : null;
}

// Serves a port that isn't shared, as E2B's own host does. A request to a
// paused sandbox created with `autoResume` resumes it, as E2B's auto-resume
// does: paid by the key that created it, serialized so simultaneous visitors
// buy one lease, and sent again. It never extends a running sandbox's lease
// nor counts as activity, and never carries the wake's traffic token: a
// private sandbox still needs the caller's own.
async function sendResuming(
    request: Request,
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
    { owner, autoResume }: GensSandbox,
) {
    const origin = providerOrigin(env, sandboxID, port);
    if (!autoResume) return send(request, origin);
    const replay = replayable(request);
    const response = await send(request, origin);
    // E2B's edge answers a paused sandbox with its own 502 page, and so may
    // an app: the provider says which.
    if (response.status !== 502) return response;
    const resumed = await resume(
        env,
        sandboxID,
        port,
        owner,
        autoResume === owner ? null : autoResume,
    );
    if (resumed instanceof Response) return resumed;
    // A sandbox already running was resumed by another visitor, or its app
    // answered like that: only a request safe to repeat is sent again.
    const repeat =
        resumed === "resumed" || ["GET", "HEAD"].includes(request.method);
    return replay && repeat
        ? send(request, origin, undefined, replay.body)
        : response;
}

// Resumes a paused sandbox for sendResuming, or says it runs, or refuses.
async function resume(
    env: CloudflareBindings,
    sandboxID: string,
    port: number,
    owner: string,
    apiKeyId: string | null,
) {
    // Only a paused sandbox resumes: not a killed one, nor a running one.
    const sandbox = await getSandbox(env, sandboxID);
    if (!sandbox) {
        gensSandboxes.delete(sandboxID);
        return notGens();
    }
    if (sandbox.state === "running") {
        // Look again only after 30 seconds, so 502s from a running sandbox,
        // as to a HEAD with nothing listening, cost no E2B call each.
        gensSandboxes.set(sandboxID, {
            sandbox: { owner },
            until: Math.min(Date.parse(sandbox.endAt), Date.now() + 30_000),
        });
        return "running";
    }
    const woken = await env.AZURE_PORT_WAKE.getByName(sandboxID).wake({
        sandboxId: sandboxID,
        port,
        apiKeyId,
    });
    if (!(woken instanceof Response)) return "resumed";
    // A wake that failed, as for a payer that can't pay, is tried again here
    // only after a minute.
    gensSandboxes.set(sandboxID, {
        sandbox: { owner },
        until: Date.now() + 60_000,
    });
    return woken;
}

async function forwardPort(
    request: Request,
    env: CloudflareBindings,
    ctx: ExecutionContext,
    { port, sandboxID }: { port: number; sandboxID: string },
) {
    if (
        env.ENVIRONMENT === "staging" &&
        request.headers.has("e2b-sandbox-id")
    ) {
        const headers = new Headers(request.headers);
        headers.set("e2b-sandbox-id", sandboxID);
        request = new Request(request, { headers });
    }
    // envd checks its own token, so its port is never shared. A call it
    // accepts is the owner's work in the sandbox: activity.
    const gate = await unknownSandboxGate(env, ctx, sandboxID);
    if (gate.refused) {
        writeRateLimitRefusal(
            env,
            request,
            "sandbox-port",
            "UNKNOWN_SANDBOX_RATE_LIMITER",
        );
        return portRefusal(429, tooManyUnknownSandboxes);
    }
    if (port === ENVD_PORT) {
        const gens = await madeByGen(env, sandboxID);
        if (!gens) {
            await gate.unknown();
            return notGens();
        }
        gate.served();
        const response = await sendResuming(
            request,
            env,
            sandboxID,
            port,
            gens,
        );
        if (authenticatedEnvdActivity(request, response)) {
            noteRequestActivity(env, ctx, sandboxID);
        }
        return response;
    }
    const shared = await cachedSharedPort(env, sandboxID, port);
    if (!shared) {
        const gens = await madeByGen(env, sandboxID);
        if (!gens) {
            await gate.unknown();
            return notGens();
        }
        gate.served();
        return sendResuming(request, env, sandboxID, port, gens);
    }
    gate.served();
    if (shared.discordPublicKey) {
        return receiveDiscordInteraction(
            request,
            shared.discordPublicKey,
            (job) =>
                env.AZURE_PORT_WAKE.getByName(sandboxID).enqueueDiscord(
                    shared,
                    job,
                ),
        );
    }
    const secret = await sha256(request.headers.get(shared.header) ?? "");
    if (secret !== shared.secretHash) {
        return portRefusal(
            403,
            `This port needs the secret it was shared with in ${shared.header}.`,
        );
    }
    if (isAzureSandbox(sandboxID)) {
        // Native Azure suspension can happen before a paid lease ends.
        // Resolve the provider state before sending the first request.
        const woken =
            await env.AZURE_PORT_WAKE.getByName(sandboxID).wake(shared);
        if (woken instanceof Response) return woken;
        const headers = new Headers(request.headers);
        headers.set("authorization", `Bearer ${await azureIngressToken(env)}`);
        return send(new Request(request, { headers }), woken.origin);
    }
    const key = `${port}-${sandboxID}`;
    const wake = async () => {
        const woken =
            await env.AZURE_PORT_WAKE.getByName(sandboxID).wake(shared);
        if (!(woken instanceof Response)) wokenPorts.set(key, woken);
        return woken;
    };
    const cached = wokenPorts.get(key);
    let woken =
        cached && cached.until - Date.now() >= WAKE_MARGIN_MS
            ? cached
            : await wake();
    if (woken instanceof Response) return woken;
    noteRequestActivity(env, ctx, sandboxID);
    const replay = woken === cached ? replayable(request) : null;
    const response = await send(request, woken.origin, woken.token);
    // A sandbox that stopped inside the cached lease, paused idle or by its
    // owner or killed, answers 502 from E2B's edge, and so may its app: the
    // provider says which. A request that can be sent again wakes it and
    // tries again; any other, the next one.
    if (
        woken !== cached ||
        response.status !== 502 ||
        (await getSandbox(env, sandboxID))?.state === "running"
    ) {
        return response;
    }
    wokenPorts.delete(key);
    if (!replay) return response;
    woken = await wake();
    return woken instanceof Response
        ? woken
        : send(request, woken.origin, woken.token, replay.body);
}

// Notes a CPU busy over the cron's last interval as activity, so the idle
// timeout counts from the end of a job. Returns whether E2B had metrics.
async function noteBusyCpu(env: CloudflareBindings, sandboxID: string) {
    const start = Math.floor(Date.now() / 1000) - CRON_SECONDS;
    const samples = await e2b(
        env,
        `/sandboxes/${sandboxID}/metrics?start=${start}`,
    )
        .then((response) =>
            response.ok ? response.json<{ cpuUsedPct: number }[]>() : [],
        )
        .catch(() => []);
    if (!samples.length) return false;
    const cpu =
        samples.reduce((sum, sample) => sum + sample.cpuUsedPct, 0) /
        samples.length;
    if (cpu >= BUSY_CPU_PCT) await noteActivity(env, sandboxID);
    return true;
}

// When a kept sandbox was last active: its last resume (a wake starts a new
// run), a request to a shared port, a connect by its owner, a busy CPU, or a
// gen request with its own key (an agent at work in it). Read now, not with
// the cron's other rows, as a request may have come in since.
async function lastActive(env: CloudflareBindings, sandbox: SandboxDetail) {
    const db = drizzle(env.DB);
    const [keep, ownKey] = await Promise.all([
        db
            .select({ activeAt: sandboxKeep.activeAt })
            .from(sandboxKeep)
            .where(eq(sandboxKeep.sandboxId, sandbox.sandboxID))
            .get(),
        db
            .select({ lastRequest: apikey.lastRequest })
            .from(apikey)
            .where(
                and(
                    eq(apikey.referenceId, localOwner(env, sandbox) ?? ""),
                    eq(apikey.name, `polli-sandbox-${sandbox.sandboxID}`),
                ),
            )
            .get(),
    ]);
    return Math.max(
        Date.parse(sandbox.startedAt),
        keep?.activeAt?.getTime() ?? 0,
        ownKey?.lastRequest?.getTime() ?? 0,
    );
}

/**
 * Keeps each kept sandbox running until its timeout, through this API as the
 * key that set it: every renewal is checked and charged like the owner's own.
 * A running sandbox is topped back up to 10 minutes of lease; before E2B would
 * end its 24-hour run, a pause and resume starts a new run instead, giving up
 * the rest of the lease like any pause. A paused one (a missed renewal, a
 * failed resume, E2B's own pause) is resumed, as the owner's own pause has
 * ended its keep. With an idle timeout, a sandbox without activity for that
 * long is paused instead, and stays paused until a wake. The keep ends when
 * the sandbox is gone, or the key is gone or may no longer run sandboxes. A
 * payer that cannot pay keeps the keep: the sandbox pauses when its lease
 * runs out (with autoPause off, E2B ends it, and the keep with it), and the
 * first run after the payer can pay again resumes it.
 */
export async function keepSandboxes(
    env: CloudflareBindings,
    ctx: ExecutionContext,
) {
    if (!env.E2B_API_KEY) return;
    await ensureConfigured({
        level: env.LOG_LEVEL || "debug",
        format: env.LOG_FORMAT || "text",
    });
    const log = getLogger(["gen", "sandbox-keeper"]);
    const db = drizzle(env.DB);
    const now = Date.now();
    await db.delete(sandboxKeep).where(lte(sandboxKeep.until, new Date(now)));
    const end = async (sandboxID: string, why: string) => {
        log.info("Ending the keep of sandbox {sandboxID}: {why}", {
            sandboxID,
            why,
        });
        await db
            .delete(sandboxKeep)
            .where(eq(sandboxKeep.sandboxId, sandboxID));
    };
    const keep = async ({
        sandboxId: sandboxID,
        apiKeyId,
        until,
        idleTimeout,
    }: typeof sandboxKeep.$inferSelect) => {
        const sandbox = await getSandbox(env, sandboxID);
        if (!sandbox) return end(sandboxID, "it is gone");
        const paused = sandbox.state === "paused";
        const nativeIdle = isAzureSandbox(sandboxID) && idleTimeout !== null;
        if (paused && nativeIdle) return;
        const measured =
            !paused &&
            !nativeIdle &&
            idleTimeout !== null &&
            (await noteBusyCpu(env, sandboxID));
        const quiet =
            idleTimeout !== null &&
            !nativeIdle &&
            (await lastActive(env, sandbox)) <= now - idleTimeout * 1000;
        // Paused while quiet, it waits for a request to a shared port or a
        // connect to wake it. Paused otherwise (a failed restart, a missed or
        // unpaid renewal), it is resumed.
        if (paused && quiet) return;
        // Without metrics, a job may still run: check again next time.
        const idle = !paused && quiet && measured;
        const renewTo = Math.min(
            now + KEEP_LEASE_SECONDS * 1000,
            until.getTime(),
        );
        if (!idle && !paused && renewTo <= Date.parse(sandbox.endAt)) return;
        const payer = await loadPayer(env, apiKeyId, localOwner(env, sandbox));
        if (!payer) return end(sandboxID, "its payer is gone");
        const api = payerApi(env, ctx, payer);
        const post = (action: string, body = {}) =>
            api(sandboxID, action, body);
        const timeout = Math.ceil((renewTo - now) / 1000);
        const restart = !paused && runEnd(sandbox, now) < now + timeout * 1000;
        if (idle) log.info("Pausing idle sandbox {sandboxID}", { sandboxID });
        const responses = idle
            ? [await post("pause")]
            : [
                  ...(restart ? [await post("pause")] : []),
                  await post(paused || restart ? "connect" : "timeout", {
                      timeout,
                  }),
              ];
        const failed = responses.find((response) => !response.ok);
        if (!failed) return;
        await failed.body?.cancel().catch(() => {});
        const why = `HTTP ${failed.status}`;
        // A key that may no longer run sandboxes ends the keep. Anything else,
        // such as a payer out of credit (402), is tried again every run until
        // the keep ends.
        if (failed.status === 403) return end(sandboxID, why);
        log.info("Not renewing sandbox {sandboxID}: {why}", { sandboxID, why });
    };
    const kept = await db.select().from(sandboxKeep);
    await Promise.all(
        kept.map((row) =>
            keep(row).catch(() =>
                log.error("Keeping sandbox {sandboxID} failed", {
                    sandboxID: row.sandboxId,
                }),
            ),
        ),
    );
}
