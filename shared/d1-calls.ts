import { AsyncLocalStorage } from "node:async_hooks";
import { getLogger } from "@logtape/logtape";
import { createMiddleware } from "hono/factory";
import { routePath } from "hono/route";
import { disconnectedAt, watchDisconnect } from "./caller-disconnect.ts";
import { getTinybirdDatasourceIngestUrl } from "./events.ts";

// Records every D1 call in d1_call_event so a D1 stall can be traced to what
// was running in the seconds before it: the culprit starts before the stall,
// the queued victims after. Calls are summed per second, route and query, and
// each isolate sends its sums in one request FLUSH_MS after the first of
// them, so the telemetry adds a few Tinybird requests per second, not one
// per request.
// Only the SQL text (placeholders, never bound values), timings and the route
// pattern are sent: no URLs, prompts or error messages.
//
// Every call also retries D1's overload refusals, telemetry or not.

const FLUSH_MS = 10_000;
// A long scope (the leaderboard cron) sends early instead of growing.
const MAX_BUFFERED = 500;

export type D1Env = {
    DB: D1Database;
    ENVIRONMENT?: string;
    // "on" in the deployed production and staging Workers only. Local runs
    // and tests record nothing: tests assert on every outgoing request.
    D1_CALL_TELEMETRY?: string;
    // Unset in test envs that construct a Worker entrypoint by hand.
    TINYBIRD_INGEST_URL?: string;
    TINYBIRD_INGEST_TOKEN?: string;
};

export type D1Caller = { route_path: string; method: string };

/** Names the D1 calls of a Worker RPC method, such as "MediaLibrary.list". */
export const rpcCaller =
    (name: string): (() => D1Caller) =>
    () => ({ route_path: name, method: "RPC" });

type D1CallMeta = {
    sql_duration_ms?: number;
    rows_read?: number;
    rows_written?: number;
};

/** One second of one query on one route, as sent to d1_call_event. */
type D1Calls = D1Caller & {
    timestamp: string;
    service: string;
    environment?: string;
    query_id: string;
    error_code: string;
    calls: number;
    // The calls that came with D1's own figures (all() and run() do, first()
    // and raw() do not): none means the three sums below were not measured.
    measured: number;
    total_ms: number;
    max_ms: number;
    sql_ms: number;
    rows_read: number;
    rows_written: number;
};

type Scope = {
    service: string;
    env: D1Env;
    waitUntil: (promise: Promise<unknown>) => void;
    caller: () => D1Caller;
};

const scope = new AsyncLocalStorage<Scope>();
const noRetry = new AsyncLocalStorage<true>();
// When the request's background work must be done, as a time in ms.
const deadline = new AsyncLocalStorage<() => number>();
const timedDatabases = new WeakSet<D1Database>();
const statements = new WeakMap<
    D1PreparedStatement,
    { stmt: D1PreparedStatement; sql: string }
>();

// Shared by every request the isolate serves.
const buffered = new Map<string, D1Calls>();
const queryIds = new Map<string, string>();
let newQueries: { query_id: string; service: string; sql: string }[] = [];
// While a flush is on its way. A time, not a flag, so a timer that died with
// its request cannot stop later ones.
let flushBy = 0;

/** Runs `run` in a scope whose D1 calls are recorded as `service`. */
export function withD1Calls<T>(
    service: string,
    env: D1Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
    caller: () => D1Caller,
    run: () => T,
): T {
    timeDatabase(env.DB);
    if (
        env.D1_CALL_TELEMETRY !== "on" ||
        !env.TINYBIRD_INGEST_URL ||
        !env.TINYBIRD_INGEST_TOKEN
    )
        return run();
    const current: Scope = {
        service,
        env,
        waitUntil: (promise) => ctx.waitUntil(promise),
        caller,
    };
    return scope.run(current, run);
}

/** Names later D1 calls after the matched route pattern, never the URL:
 * image prompts sit in the path. */
export const nameD1Caller = createMiddleware(async (c, next) => {
    const current = scope.getStore();
    if (current) {
        current.caller = () => {
            // The running handler's route. In "*" middleware, the last
            // matching route: the endpoint, unless a later route such as
            // "/:id" also matches the path.
            const path = routePath(c);
            return {
                route_path: path.includes("*") ? routePath(c, -1) : path,
                method: c.req.method,
            };
        };
    }
    await next();
});

// Patched in place, once per binding, so `env.DB` keeps its identity (the
// model registry cache compares it) and every holder of the binding is
// timed and retried. Calls outside a scope are timed but not recorded.
function timeDatabase(db: D1Database): void {
    // Test envs built by hand may have no binding.
    if (!db || timedDatabases.has(db)) return;
    timedDatabases.add(db);
    const { prepare, batch } = db;
    db.prepare = (sql: string) => timedStatement(prepare.call(db, sql), sql);
    // Test stand-ins may implement prepare() only.
    if (!batch) return;
    db.batch = ((list: D1PreparedStatement[]) => {
        const entries = list.map(
            (s) => statements.get(s) ?? { stmt: s, sql: "" },
        );
        // One query per distinct statement, however long the batch.
        return timeCall(
            [...new Set(entries.map((e) => e.sql))].join(";\n"),
            () =>
                batch.call(
                    db,
                    entries.map((e) => e.stmt),
                ),
        );
    }) as D1Database["batch"];
}

function timedStatement(
    stmt: D1PreparedStatement,
    sql: string,
): D1PreparedStatement {
    const timed = {
        bind: (...values: unknown[]) =>
            timedStatement(stmt.bind(...values), sql),
        first: (column?: string) =>
            timeCall(sql, () =>
                column === undefined ? stmt.first() : stmt.first(column),
            ),
        all: () => timeCall(sql, () => stmt.all()),
        run: () => timeCall(sql, () => stmt.run()),
        raw: (...args: [{ columnNames?: boolean }?]) =>
            timeCall(sql, () => stmt.raw(...(args as []))),
    } as unknown as D1PreparedStatement;
    statements.set(timed, { stmt, sql });
    return timed;
}

// D1 refuses calls from its queue while another database on its machine
// stalls it (Cloudflare case 02474206), before the query runs, so a retry
// cannot repeat a write. Only these two refusals, in D1's exact wording, are
// retried: any other overload ("Too many resources consumed" adds load) or
// error, such as a lost connection, may have run the query or would add load.
const QUEUE_REFUSAL =
    /^(D1_ERROR: )?D1 DB is overloaded\. (Requests queued for too long|Too many requests queued)\./;
// Retry short stalls quickly. Production queue refusals can last 5–7 s,
// so reserve the last attempt for 7–10 s after the first refusal. Jitter
// both waits so isolates do not all retry together. The budget is per call.
const RETRY_DELAYS_MS = [
    [500, 1500],
    [6500, 8500],
] as const;

const retryWait = ([min, max]: readonly [number, number]) =>
    min + Math.random() * (max - min);

// Cloudflare stops a request's background work 30 s after its caller
// disconnects. Retries stop waiting 28 s after, so the writes after them
// and their telemetry still fit.
const AFTER_DISCONNECT_MS = 28_000;

/**
 * Runs `run`, a request's whole handling, with its D1 retries ending in time
 * if the caller disconnects: before the provider answers, mid-stream, or
 * before `run` starts. It starts watching for the disconnect, which every
 * other deadline after one reads from the same record.
 */
export function withD1DisconnectDeadline<T>(request: Request, run: () => T): T {
    if (disconnectedAt(request.signal) === undefined)
        watchDisconnect(request.signal);
    return deadline.run(
        () =>
            (disconnectedAt(request.signal) ?? Infinity) + AFTER_DISCONNECT_MS,
        run,
    );
}

/**
 * Runs `call` with its D1 refusals failing at once, for callers that must not
 * wait, such as a realtime session that keeps spending while it is funded.
 * A lazy query (Drizzle's) must be awaited inside `call`.
 */
export function withoutD1Retry<T>(call: () => T): T {
    return noRetry.run(true, call);
}

const doneBy = () => deadline.getStore()?.() ?? Infinity;

async function timeCall<T>(sql: string, call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        const startedAt = Date.now();
        try {
            const result = await call();
            record(sql, attempt > 0, startedAt, d1Meta(result));
            return result;
        } catch (error) {
            record(sql, attempt > 0, startedAt, undefined, error);
            const delay = RETRY_DELAYS_MS[attempt];
            if (
                delay === undefined ||
                noRetry.getStore() ||
                !(error instanceof Error) ||
                !QUEUE_REFUSAL.test(error.message)
            )
                throw error;
            const remaining = doneBy() - Date.now();
            let wait = retryWait(delay);
            // Late settlement may still have time for a short final retry.
            if (attempt > 0 && wait > remaining)
                wait = retryWait(RETRY_DELAYS_MS[0]);
            if (wait > remaining) throw error;
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
    }
}

// all() and run() return D1's own execution time and row counts; first() and
// raw() return rows only.
function d1Meta(result: unknown): D1CallMeta | undefined {
    const metas = (Array.isArray(result) ? result : [result])
        .map((r) => (r as { meta?: D1Meta } | null)?.meta)
        .filter((m): m is D1Meta => typeof m?.duration === "number");
    if (metas.length === 0) return undefined;
    const sum = (pick: (m: D1Meta) => number | undefined) =>
        metas.reduce((total, m) => total + (pick(m) ?? 0), 0);
    return {
        sql_duration_ms: sum((m) => m.duration),
        rows_read: sum((m) => m.rows_read),
        rows_written: sum((m) => m.rows_written),
    };
}

// D1's documented failure messages, reduced to fixed labels that carry no
// query text: https://developers.cloudflare.com/d1/observability/debug-d1/
// "Too many resources consumed" also says "overloaded", so it comes first.
const D1_ERROR_KINDS: [string, RegExp][] = [
    ["reset", /was reset|be reset|DB reset because|CPU time limit/i],
    ["resource_limit", /too many resources consumed/i],
    ["overloaded", /DB is overloaded|requests queued/i],
    [
        "network",
        /network connection lost|replica disconnected|transient issue on remote node/i,
    ],
];

/**
 * The kind of D1 failure in `error` or its causes, if D1 names one. Reads
 * only D1's own message, never a wrapper such as Drizzle's "Failed query:",
 * whose bound params could contain any of these words.
 */
export function d1ErrorKind(error: unknown): string | undefined {
    let e = error;
    for (let depth = 0; depth < 4 && e instanceof Error; depth++) {
        if (/^(D1_ERROR|D1 DB)\b/.test(e.message)) {
            const message = e.message;
            return D1_ERROR_KINDS.find(([, pattern]) =>
                pattern.test(message),
            )?.[0];
        }
        e = e.cause;
    }
    return undefined;
}

function errorCode(error: unknown): string {
    const kind = d1ErrorKind(error);
    // Infra Watch counts resource limits with the other overloads.
    if (kind === "resource_limit") return "D1_OVERLOADED";
    return kind ? `D1_${kind.toUpperCase()}` : "D1_FAILED";
}

/** D1 refused the query as overloaded; callers may wrap it. */
export function isD1Overloaded(error: unknown): boolean {
    return d1ErrorMatches(error, /\b(D1_ERROR|D1 DB)\b.*(overloaded|queued)/i);
}

function d1ErrorMatches(error: unknown, pattern: RegExp): boolean {
    // A few levels only: causes can be circular.
    let e = error;
    for (let depth = 0; depth < 4 && e instanceof Error; depth++) {
        if (pattern.test(e.message)) return true;
        e = e.cause;
    }
    return false;
}

// A short stable id for the statement, so its text is sent once per isolate
// (to d1_query) instead of with every call. Placeholder lists of any length
// count as one query.
function queryId(service: string, sql: string): string {
    const shape = sql.replace(/\?(?:\s*,\s*\?)+/g, "?, ...").slice(0, 2000);
    let id = queryIds.get(shape);
    if (id) return id;
    let hash = 0x811c9dc5;
    for (let i = 0; i < shape.length; i++) {
        hash = Math.imul(hash ^ shape.charCodeAt(i), 0x01000193);
    }
    id = (hash >>> 0).toString(16).padStart(8, "0");
    queryIds.set(shape, id);
    newQueries.push({ query_id: id, service, sql: shape });
    return id;
}

// A retry is recorded under its SQL marked "-- retry", so its outcome is
// counted apart from first attempts, and still once per real call.
function record(
    sql: string,
    retry: boolean,
    startedAt: number,
    meta?: D1CallMeta,
    error?: unknown,
): void {
    const current = scope.getStore();
    if (!current) return;
    try {
        const caller = current.caller();
        // A prefix: query ids only hash the first 2000 characters.
        const query_id = queryId(
            current.service,
            retry ? `-- retry\n${sql}` : sql,
        );
        const error_code = error === undefined ? "" : errorCode(error);
        // The second the call started in, as Tinybird reads a DateTime.
        const timestamp = new Date(startedAt)
            .toISOString()
            .slice(0, 19)
            .replace("T", " ");
        const key = [
            timestamp,
            current.service,
            caller.route_path,
            caller.method,
            query_id,
            error_code,
        ].join("|");
        let sum = buffered.get(key);
        if (!sum) {
            sum = {
                timestamp,
                service: current.service,
                environment: current.env.ENVIRONMENT,
                ...caller,
                query_id,
                error_code,
                calls: 0,
                measured: 0,
                total_ms: 0,
                max_ms: 0,
                sql_ms: 0,
                rows_read: 0,
                rows_written: 0,
            };
            buffered.set(key, sum);
        }
        const duration = Date.now() - startedAt;
        sum.calls += 1;
        if (meta) sum.measured += 1;
        sum.total_ms += duration;
        sum.max_ms = Math.max(sum.max_ms, duration);
        sum.sql_ms += meta?.sql_duration_ms ?? 0;
        sum.rows_read += meta?.rows_read ?? 0;
        sum.rows_written += meta?.rows_written ?? 0;
        // A disconnected request's last calls go at once: a flush timer
        // could outlast the request.
        if (buffered.size >= MAX_BUFFERED || Date.now() + FLUSH_MS > doneBy())
            flush(current);
        else if (Date.now() >= flushBy) {
            // The first sum since the last flush: send them all in FLUSH_MS,
            // whether or not another request comes.
            const deadline = Date.now() + FLUSH_MS;
            flushBy = deadline;
            current.waitUntil(
                new Promise((resolve) => setTimeout(resolve, FLUSH_MS)).then(
                    () => {
                        // A full buffer went early: the batch started since
                        // then has a timer of its own.
                        if (flushBy === deadline) flush(current);
                    },
                ),
            );
        }
    } catch {
        // Telemetry must never change the call's outcome.
    }
}

function flush(current: Scope): void {
    flushBy = 0;
    const calls = [...buffered.values()];
    const queries = newQueries;
    buffered.clear();
    newQueries = [];
    if (calls.length > 0)
        current.waitUntil(ingest(current, "d1_call_event", calls));
    if (queries.length > 0)
        current.waitUntil(
            // A statement Tinybird did not take goes again with the next flush.
            ingest(current, "d1_query", queries).then((sent) => {
                if (!sent) newQueries.push(...queries);
            }),
        );
}

async function ingest(
    current: Scope,
    datasource: string,
    rows: object[],
): Promise<boolean> {
    // Both are set: withD1Calls records nothing otherwise.
    const { TINYBIRD_INGEST_URL: url = "", TINYBIRD_INGEST_TOKEN: token } =
        current.env;
    try {
        const response = await fetch(
            getTinybirdDatasourceIngestUrl(url, datasource),
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/x-ndjson",
                },
                body: rows.map((row) => JSON.stringify(row)).join("\n"),
            },
        );
        if (!response.ok) {
            getLogger([current.service, "d1"]).error(
                "{datasource} ingest failed: status={status}",
                { datasource, status: response.status },
            );
        }
        return response.ok;
    } catch (error) {
        getLogger([current.service, "d1"]).error(
            "{datasource} ingest failed: {error}",
            { datasource, error },
        );
        return false;
    }
}
