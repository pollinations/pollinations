import { COMMUNITY_MODEL_PREFIX } from "@shared/community-endpoints.ts";
import type { ModelHealthRow } from "@shared/model-health.ts";
import { fetchStatsPipe, getModelStats } from "@shared/utils/model-stats.ts";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { Env } from "@/env.ts";
import {
    type GenerationModelRegistry,
    getGenerationModelRegistry,
} from "../model-registry.ts";

// Authenticated Tinybird requests bypass the edge cache with cacheTtl.
// Cache successful reads only, and retry errors on the next request.
function statsCache(seconds: number) {
    return {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": seconds, "300-599": -1 },
    };
}

export async function fetchHealthRows(
    token: string,
    pipe: "model_catalog_health" | "model_health_24h",
): Promise<ModelHealthRow[]> {
    const upstream = await fetchStatsPipe(token, pipe, {
        cf: statsCache(60),
        signal: AbortSignal.timeout(5_000),
    });
    if (!upstream.ok) {
        throw new Error(`Model health fetch failed (${upstream.status})`);
    }
    const body = (await upstream.json()) as { data?: ModelHealthRow[] };
    if (!Array.isArray(body.data))
        throw new Error("Invalid model health response");
    return body.data;
}

// Private community models are owner-only, so a public listing must not name
// one, as the model asked for or as a fallback route that served it. Any ID or
// alias of a community model must resolve to a public one; a community ID the
// registry cannot resolve is dropped too, so a degraded registry hides rows
// instead of leaking them.
function isListedPublicly(registry: GenerationModelRegistry, id = ""): boolean {
    const community = registry.resolve(id)?.communityEndpoint;
    return community
        ? community.visibility === "public"
        : !id.startsWith(COMMUNITY_MODEL_PREFIX);
}

type RouteHealth = { data?: { model?: string; model_used?: string }[] };

export const modelStatusRoutes = new Hono<Env>().get(
    "/models/status",
    describeRoute({
        tags: ["🤖 Models"],
        security: [],
        summary: "Model Health Status",
        description: [
            "Pollinations-specific diagnostics, not part of the OpenAI-compatible surface. Returns the response of the public Tinybird `model_route_health` pipe without private community models: a `data` array of rows plus a `meta` array typing each column.",
            "",
            "Each model has one rollup row (`is_rollup` 1) counting the final outcome of every request, plus one row per execution route (`is_rollup` 0): the model's own primary and every fallback it fell through to, counting every attempt so a primary rescued by fallbacks cannot read as healthy. Routes that never fired have no row.",
            "",
            "Cached for 60 seconds per window and traffic scope.",
        ].join("\n"),
        parameters: [
            {
                name: "traffic",
                in: "query",
                required: false,
                description:
                    "Traffic population: all requests (default), or regular usage excluding legacy APIs and Pollinations-internal traffic.",
                schema: {
                    type: "string",
                    enum: ["all", "regular"],
                    default: "all",
                },
            },
            {
                name: "minutes",
                in: "query",
                required: false,
                description:
                    "Rolling window in minutes (default 60, maximum 10080).",
                schema: {
                    type: "integer",
                    minimum: 1,
                    maximum: 10080,
                    default: 60,
                },
            },
        ],
        responses: {
            200: {
                description:
                    "Raw Tinybird pipe response; upstream errors pass through with their status.",
            },
        },
    }),
    async (c) => {
        const query = new URLSearchParams();
        const traffic = c.req.query("traffic") ?? "all";
        if (traffic !== "all" && traffic !== "regular")
            return c.json({ error: "traffic must be all or regular" }, 400);
        query.set("traffic", traffic);
        const minutes = c.req.query("minutes");
        if (minutes !== undefined) {
            const parsed = Number(minutes);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10080)
                return c.json(
                    {
                        error: "minutes must be an integer between 1 and 10080",
                    },
                    400,
                );
            query.set("minutes", String(parsed));
        }
        const headers = {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=60",
        };
        // Share only the homepage and Model Monitor's one-hour view. A late
        // KV write belongs to its original minute, even after propagation.
        const kv =
            traffic === "regular" && query.get("minutes") === "60"
                ? c.env.KV
                : undefined;
        const minute = Math.floor(Date.now() / 60_000);
        const key = `route-health:regular:60:${minute}`;
        let body = await kv?.get<RouteHealth>(key, "json").catch(() => null);
        const remaining = Math.floor(
            ((minute + 1) * 60_000 - Date.now()) / 1000,
        );
        if (Array.isArray(body?.data) && remaining > 0) {
            headers["Cache-Control"] = `public, max-age=${remaining}`;
        } else {
            const upstream = await fetchStatsPipe(
                c.env.TINYBIRD_GEN_STATS_READ_TOKEN,
                "model_route_health",
                { params: query, cf: statsCache(60) },
            );
            if (!upstream.ok)
                return new Response(upstream.body, {
                    status: upstream.status,
                    headers,
                });
            body = await upstream.json<RouteHealth>();
            // Never give an edge hit a second lifetime in KV.
            const status = upstream.headers.get("CF-Cache-Status");
            if (
                kv &&
                Array.isArray(body.data) &&
                (status === "MISS" || status === "EXPIRED")
            ) {
                c.executionCtx.waitUntil(
                    kv
                        .put(key, JSON.stringify(body), { expirationTtl: 60 })
                        .catch(() => {}),
                );
            }
        }
        // Visibility can change between requests, including on a cache hit.
        const registry = await getGenerationModelRegistry(c.env);
        body.data = body.data?.filter(
            (row) =>
                isListedPublicly(registry, row.model) &&
                isListedPublicly(registry, row.model_used),
        );
        return new Response(JSON.stringify(body), { headers });
    },
);

// Public pipes served from our domain, each with the query params it accepts
// and their validation, so malformed values get a local 400 instead of a
// Tinybird error. Callers never see a Tinybird URL or token, and the edge
// cache shares one Tinybird query per colo every five minutes.
const intBetween = (min: number, max: number) => (value: string) =>
    /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
// Round-trips, so impossible dates like 2026-02-30 are rejected too.
const isDate = (value: string) => {
    const date = new Date(`${value}T00:00:00Z`);
    return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
};
const isShortText = (value: string) => value.length > 0 && value.length <= 64;

const PUBLIC_STATS_PIPES: Record<
    string,
    Record<string, (value: string) => boolean>
> = {
    weekly_health_stats: { weeks_back: intBetween(1, 12), start_date: isDate },
    app_top_weekly: { limit: intBetween(1, 255) },
    app_directory_public: {
        category: isShortText,
        platform: isShortText,
        limit: intBetween(1, 5000),
    },
};

export const publicStatsRoutes = new Hono<Env>().get(
    "/stats/:pipe",
    describeRoute({
        tags: ["🤖 Models"],
        summary: "Public Stats",
        description: [
            "Anonymous, read-only platform statistics: the response of a public Tinybird pipe, a `data` array of rows plus a `meta` array typing each column.",
            "",
            "Pipes and their params: `weekly_health_stats` (`weeks_back` 1-12, `start_date` YYYY-MM-DD), `app_top_weekly` (`limit` 1-255), `app_directory_public` (`category`, `platform`, `limit` 1-5000). Other params are ignored; invalid values return 400.",
            "",
            "Successful responses are cached for 5 minutes.",
        ].join("\n"),
        security: [],
        parameters: [
            {
                name: "pipe",
                in: "path",
                required: true,
                schema: {
                    type: "string",
                    enum: Object.keys(PUBLIC_STATS_PIPES),
                },
            },
        ],
        responses: {
            200: {
                description:
                    "Raw Tinybird pipe response; upstream errors pass through with their status.",
            },
            400: { description: "Invalid query param value" },
            404: { description: "Unknown pipe" },
        },
    }),
    async (c) => {
        const pipe = c.req.param("pipe");
        const params = Object.hasOwn(PUBLIC_STATS_PIPES, pipe)
            ? PUBLIC_STATS_PIPES[pipe]
            : undefined;
        if (!params) return c.json({ error: "Unknown pipe" }, 404);
        const query = new URLSearchParams();
        for (const [name, isValid] of Object.entries(params)) {
            const value = c.req.query(name);
            if (value === undefined) continue;
            if (!isValid(value))
                return c.json({ error: `${name} is invalid` }, 400);
            query.set(name, value);
        }
        const upstream = await fetchStatsPipe(
            c.env.TINYBIRD_GEN_STATS_READ_TOKEN,
            pipe,
            {
                params: query,
                cf: statsCache(300),
            },
        );
        return new Response(upstream.body, {
            status: upstream.status,
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": upstream.ok
                    ? "public, max-age=300"
                    : "no-store",
            },
        });
    },
);

export const modelStatsRoutes = new Hono<Env>().get(
    "/models/stats",
    describeRoute({
        tags: ["🤖 Models"],
        security: [],
        summary: "Model Usage Stats",
        description: [
            "Pollinations-specific usage statistics for the last 7 days, from the public Tinybird `public_model_stats` pipe: a `data` array with one row per model.",
            "",
            "`avg_cost_usd` is the median cost in US dollars of successful priced requests, 0 until a model has three. `user_count` counts distinct callers with a successful request. Models appear once they have three successful requests from at least two callers. Private community models are never listed.",
            "",
            "Refreshed hourly.",
        ].join("\n"),
        responses: {
            200: { description: "Raw Tinybird pipe rows" },
        },
    }),
    async (c) => {
        const stats = await getModelStats(c.env, c.var.log);
        if (stats === null) {
            return c.json({ data: [] }, 200, { "Cache-Control": "no-store" });
        }
        c.header("Cache-Control", "public, max-age=300");
        const registry = await getGenerationModelRegistry(c.env);
        return c.json({
            ...stats,
            data: stats.data.filter((row) =>
                isListedPublicly(registry, row.model),
            ),
        });
    },
);
