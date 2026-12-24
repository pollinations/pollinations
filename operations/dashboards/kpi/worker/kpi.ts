import { Hono } from "hono";
import type { Env } from "./env.ts";

// Data start date - Oct 1, 2025
const DATA_START_TIMESTAMP_SEC = Date.UTC(2025, 9, 1) / 1000;

const MAX_WEEKS_BACK = 20;

// Helper to fetch from Tinybird with caching, retry, and error logging
// Uses Cloudflare Cache API to avoid hammering Tinybird on concurrent page loads
const TINYBIRD_CACHE_TTL = 1800; // 30 minutes
// A finished week's numbers do not change, and re-scanning it cost ~1 GB per
// pipe on every cold load. A week counts as finished one day after it ends, so
// late events have landed.
const FINISHED_WEEK_CACHE_TTL = 7 * 86400;
// Part of the cache key, not the request. A changed pipe, or a change to the
// traffic classification in generation_events_classified, keeps serving old
// results for up to FINISHED_WEEK_CACHE_TTL because a Worker redeploy does not
// clear the cache — bump this in the same commit as the change.
const TINYBIRD_CACHE_VERSION = "9";

async function fetchTinybird(
    env: Env["Bindings"],
    pipe: string,
    params: Record<string, string | number> = {},
    finishedWeek = false,
): Promise<{
    data: unknown[];
    error?: string;
    status?: number;
    pipe?: string;
}> {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        query.set(k, String(v));
    }
    const url = `${new URL(env.TINYBIRD_INGEST_URL).origin}/v0/pipes/${pipe}.json?${query}`;

    // Check Cloudflare edge cache first
    const cache = await caches.open("admin-kpi");
    const cacheKey = new Request(`${url}&__v=${TINYBIRD_CACHE_VERSION}`);
    const cached = await cache.match(cacheKey);
    if (cached) {
        const json = (await cached.json()) as { data: unknown[] };
        return { data: json.data };
    }

    const cacheAtEdge = (data: unknown[], ttl: number) =>
        cache.put(
            cacheKey,
            Response.json(
                { data },
                {
                    headers: { "Cache-Control": `public, max-age=${ttl}` },
                },
            ),
        );

    // Share finished weeks across locations without restarting their seven-day TTL.
    const weeks = finishedWeek ? env.KPI_FINISHED_WEEKS : undefined;
    if (weeks) {
        const saved = await weeks
            .get<{ data: unknown[]; expiresAt: number }>(cacheKey.url, "json")
            .catch(() => null);
        if (saved && Array.isArray(saved.data)) {
            const remaining = saved.expiresAt - Math.floor(Date.now() / 1000);
            if (remaining > 0 && remaining <= FINISHED_WEEK_CACHE_TTL) {
                await cacheAtEdge(saved.data, remaining).catch(() => {});
                return { data: saved.data };
            }
        }
    }

    const headers = { Authorization: `Bearer ${env.TINYBIRD_READ_TOKEN}` };

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await fetch(url, { headers });
            if (res.ok) {
                const json = (await res.json()) as { data: unknown[] };
                if (!Array.isArray(json.data))
                    throw new Error("Missing Tinybird data");
                const ttl = finishedWeek
                    ? FINISHED_WEEK_CACHE_TTL
                    : TINYBIRD_CACHE_TTL;
                const expiresAt = Math.floor(Date.now() / 1000) + ttl;
                await Promise.allSettled([
                    cacheAtEdge(json.data, ttl),
                    weeks?.put(
                        cacheKey.url,
                        JSON.stringify({ data: json.data, expiresAt }),
                        { expiration: expiresAt },
                    ),
                ]);
                return { data: json.data };
            }
            const body = await res.text();
            const errorDetail = `pipe=${pipe} params=${JSON.stringify(params)} status=${res.status} body=${body.slice(0, 500)}`;
            console.error(
                `[Tinybird] FAILED attempt ${attempt + 1}/2: ${errorDetail}`,
            );
            // Retry on 408 (timeout), 429 (rate limit), or 5xx
            if (
                attempt === 0 &&
                (res.status === 408 || res.status === 429 || res.status >= 500)
            ) {
                const delay = res.status === 429 ? 2000 : 1000;
                console.error(
                    `[Tinybird] Retrying ${pipe} in ${delay}ms (status=${res.status})`,
                );
                await new Promise((r) => setTimeout(r, delay));
                continue;
            }
            return {
                data: [],
                error: `Tinybird ${res.status}: ${body.slice(0, 300)}`,
                status: res.status,
                pipe,
            };
        } catch (e) {
            console.error(
                `[Tinybird] NETWORK ERROR attempt ${attempt + 1}/2: pipe=${pipe} error=${e}`,
            );
            if (attempt === 0) {
                await new Promise((r) => setTimeout(r, 1000));
                continue;
            }
            return { data: [], error: `Network error: ${e}`, pipe };
        }
    }
    return { data: [], error: "Exhausted retries", pipe };
}

// Get ISO Monday dates for each week going back N weeks
function getWeekMondays(weeksBack: number): string[] {
    const mondays: string[] = [];
    const now = new Date();
    // Current week's Monday
    const today = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const dayOfWeek = today.getUTCDay();
    const currentMonday = new Date(today);
    currentMonday.setUTCDate(
        today.getUTCDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1),
    );

    for (let i = weeksBack; i >= 0; i--) {
        const monday = new Date(currentMonday);
        monday.setUTCDate(currentMonday.getUTCDate() - i * 7);
        mondays.push(monday.toISOString().split("T")[0]);
    }
    return mondays;
}

// Fetch a Tinybird pipe week-by-week (serial) and merge results.
// Each call queries a single week via start_date, avoiding the 10s timeout.
async function fetchTinybirdByWeek(
    env: Env["Bindings"],
    pipe: string,
    weeksBack: number,
): Promise<{ data: unknown[]; errors: string[] }> {
    const mondays = getWeekMondays(weeksBack);
    const allData: unknown[] = [];
    const errors: string[] = [];

    for (const monday of mondays) {
        const finished = Date.parse(monday) + 8 * 86400_000 <= Date.now();
        const result = await fetchTinybird(
            env,
            pipe,
            { start_date: monday },
            finished,
        );
        if (result.error) {
            errors.push(`${monday}: ${result.error}`);
        }
        if (result.data.length > 0) {
            allData.push(...result.data);
        }
    }
    return { data: allData, errors };
}

export const kpiRoutes = new Hono<Env>();

// Tinybird: Weekly registrations from the week of Oct 1, 2025, with running
// account totals. Every week is read so the totals include older accounts; the
// snapshot holds current accounts only, so deleted ones are not counted.
// `banned` and `held` are the week's signups that are banned or held now.
kpiRoutes.get("/registrations", async (c) => {
    const result = await fetchTinybird(c.env, "kpi_registrations");
    if (result.error) return c.json({ error: result.error, data: [] }, 500);
    const firstWeek = getWeekStart(new Date(DATA_START_TIMESTAMP_SEC * 1000));
    let total = 0;
    let unbanned = 0;
    let unheld = 0;
    const data = [];
    for (const row of result.data as Array<{
        week_start: string;
        registrations: number;
        banned: number;
        held: number;
    }>) {
        total += row.registrations;
        unbanned += row.registrations - row.banned;
        unheld += row.registrations - row.held;
        if (row.week_start < firstWeek) continue;
        data.push({
            ...row,
            total_accounts: total,
            unbanned_accounts: unbanned,
            unheld_accounts: unheld,
        });
    }
    return c.json({ data });
});

kpiRoutes.get("/registrations/daily", async (c) => {
    const result = await fetchTinybird(c.env, "kpi_registrations", {
        granularity: "day",
        min_created_at: (Math.floor(Date.now() / 86400000) - 14) * 86400,
    });
    if (result.error) return c.json({ error: result.error, data: [] }, 500);
    // An older pipe ignores granularity and returns weekly rows. Never render
    // that as a week of zero signups while the Tinybird update is pending.
    if (result.data.some((row) => !row || !("date" in Object(row)))) {
        return c.json(
            { error: "Daily registrations are unavailable", data: [] },
            503,
        );
    }
    return c.json({ data: result.data });
});

// D7 activations: first regular request within 7 days of registration.
// Tinybird joins d1_user with the regular-only first-activity aggregate.
kpiRoutes.get("/activations", async (c) => {
    const result = await fetchTinybird(c.env, "kpi_activations", {
        min_created_at: DATA_START_TIMESTAMP_SEC,
    });
    if (result.error) return c.json({ error: result.error, data: [] }, 500);
    return c.json({ data: result.data });
});

// Helper: parse weeks_back from query, capped at MAX_WEEKS_BACK
function parseWeeksBack(
    c: { req: { query: (k: string) => string | undefined } },
    fallback = 12,
): number {
    const raw = c.req.query("weeks_back");
    const parsed = raw ? parseInt(raw, 10) : fallback;
    return Math.min(Number.isNaN(parsed) ? fallback : parsed, MAX_WEEKS_BACK);
}

// Tinybird: WAU — fetched week-by-week to avoid 10s timeout
kpiRoutes.get("/wau", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_active_users",
        parseWeeksBack(c),
    );
    return c.json({ data: result.data });
});

// Tinybird: Usage stats — fetched week-by-week to avoid 10s timeout
kpiRoutes.get("/usage", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_usage_stats",
        parseWeeksBack(c),
    );
    return c.json({ data: result.data });
});

// Tinybird: requests and cost across every traffic group, incl. legacy
kpiRoutes.get("/traffic-totals", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_traffic_totals",
        parseWeeksBack(c),
    );
    return c.json({ data: result.data });
});

// Tinybird: Agent/MCP usage — separate from existing model KPIs.
kpiRoutes.get("/agent-mcp-usage", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_agent_mcp_usage",
        parseWeeksBack(c),
    );
    // A missing pipe or failed week is unavailable, not zero activity.
    if (result.errors.length) {
        return c.json({ error: "Agent/MCP usage unavailable", data: [] }, 503);
    }
    return c.json({ data: result.data });
});

kpiRoutes.get("/official-apps", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_official_app_usage",
        parseWeeksBack(c),
    );
    if (result.errors.length) {
        return c.json(
            { error: "Official app usage unavailable", data: [] },
            503,
        );
    }
    return c.json({ data: result.data });
});

// Tinybird: Retention — multi-week cohort query, cannot split by week
kpiRoutes.get("/retention", async (c) => {
    const result = await fetchTinybird(c.env, "weekly_retention", {
        weeks_back: parseWeeksBack(c, 8),
    });
    if (result.error) return c.json({ error: result.error, data: [] }, 500);
    return c.json({ data: result.data });
});

// Tinybird: Health stats — fetched week-by-week to avoid 10s timeout
kpiRoutes.get("/health", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_health_stats",
        parseWeeksBack(c),
    );
    return c.json({ data: result.data });
});

// Helper: Get Monday of the week for a date (ISO week starts on Monday)
function getWeekStart(date: Date): string {
    const dayOfWeek = date.getUTCDay();
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(
        Date.UTC(
            date.getUTCFullYear(),
            date.getUTCMonth(),
            date.getUTCDate() + mondayOffset,
        ),
    );
    return monday.toISOString().split("T")[0];
}

// Tinybird: Fetch and aggregate daily Stripe revenue into weekly
async function fetchStripeRevenue(
    env: Env["Bindings"],
    weeksBack: number,
): Promise<Array<{ week: string; revenue: number; purchases: number }>> {
    // Include the current partial week plus every requested full week.
    const daysBack = (weeksBack + 1) * 7;
    const result = await fetchTinybird(env, "daily_stripe_revenue", {
        days_back: daysBack,
    });
    if (result.error) return [];

    const data = { data: result.data } as {
        data: Array<{ date: string; revenue: number; purchases: number }>;
    };

    // Aggregate daily data into weekly
    const weeklyData: Record<string, { revenue: number; purchases: number }> =
        {};

    for (const row of data.data) {
        const date = new Date(row.date);
        const weekStart = getWeekStart(date);

        if (!weeklyData[weekStart]) {
            weeklyData[weekStart] = { revenue: 0, purchases: 0 };
        }
        weeklyData[weekStart].revenue += row.revenue;
        weeklyData[weekStart].purchases += row.purchases;
    }

    return Object.entries(weeklyData)
        .map(([week, d]) => ({ week, ...d }))
        .sort((a, b) => a.week.localeCompare(b.week));
}

kpiRoutes.get("/revenue", async (c) => {
    const result = (await fetchStripeRevenue(c.env, parseWeeksBack(c))).map(
        (row) => ({
            ...row,
            revenue: Math.round(row.revenue * 100) / 100,
        }),
    );

    return c.json({ data: result });
});

// Tinybird: Daily Stripe revenue for this week versus the same days last week.
kpiRoutes.get("/revenue/daily", async (c) => {
    const result = await fetchTinybird(c.env, "daily_stripe_revenue", {
        days_back: 14,
    });
    if (result.error) return c.json({ error: result.error, data: [] }, 500);
    return c.json({ data: result.data });
});

kpiRoutes.get("/new-payers", async (c) => {
    const mondays = getWeekMondays(parseWeeksBack(c));
    const result = await fetchTinybird(c.env, "weekly_new_stripe_payers", {
        start_date: mondays[0],
    });
    if (result.error)
        return c.json(
            { error: "New Stripe payers unavailable", data: [] },
            503,
        );
    const counts = new Map(
        (result.data as Array<{ week: string; new_payers: number }>).map(
            (row) => [row.week, row.new_payers],
        ),
    );
    // A successful query with no first payments is zero; failed reads stay blank.
    return c.json({
        data: mondays.map((week) => ({
            week,
            new_payers: counts.get(week) ?? 0,
        })),
    });
});

// Tinybird: B2B/B2C User Segments — fetched week-by-week to avoid 10s timeout
kpiRoutes.get("/user-segments", async (c) => {
    const result = await fetchTinybirdByWeek(
        c.env,
        "weekly_user_segment",
        parseWeeksBack(c),
    );
    return c.json({ data: result.data });
});

async function fetchPublicGithub(url: string): Promise<Response> {
    // Public kpi-data snapshots. Only successes are cached, so a file that is
    // missing or briefly unreachable shows up as soon as it is back.
    const cache = await caches.open("kpi-public-github");
    const key = new Request(url);
    const cached = await cache.match(key);
    if (cached) return cached;
    const response = await fetch(url, {
        headers: { "User-Agent": "KPI-Dashboard" },
    });
    if (response.ok) {
        const stored = new Response(response.clone().body, {
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=1800",
            },
        });
        await cache.put(key, stored);
    }
    return response;
}

// Daily authenticated Actions snapshot. Paging the issues API anonymously on
// every load ran into GitHub's rate limit on Cloudflare's shared IPs.
kpiRoutes.get("/app-submissions", async (c) => {
    const res = await fetchPublicGithub(
        "https://raw.githubusercontent.com/pollinations/pollinations/kpi-data/github-app-submissions.json",
    );
    if (!res.ok) {
        return c.json(
            { error: "App submission snapshots unavailable", data: [] },
            502,
        );
    }
    return c.json({ data: await res.json() });
});

// Daily Actions snapshot of the public Discord invite counts.
kpiRoutes.get("/discord", async (c) => {
    const res = await fetchPublicGithub(
        "https://raw.githubusercontent.com/pollinations/pollinations/kpi-data/discord-members.json",
    );
    if (!res.ok) {
        return c.json(
            { error: "Discord member snapshots unavailable", data: [] },
            502,
        );
    }
    return c.json({ data: await res.json() });
});

// Daily authenticated Actions snapshots, not anonymous per-visit API reads.
kpiRoutes.get("/github", async (c) => {
    const res = await fetchPublicGithub(
        "https://raw.githubusercontent.com/pollinations/pollinations/kpi-data/github-stars.json",
    );

    if (!res.ok)
        return c.json({ error: "GitHub star snapshots unavailable" }, 502);
    const data = (await res.json()) as Array<{
        date: string;
        stars: number;
        capturedAt: string;
    }>;
    const latest = data.at(-1);
    return c.json({
        stars: latest?.stars,
        capturedAt: latest?.capturedAt,
        data,
    });
});
