import { COMMUNITY_MODEL_PREFIX } from "@shared/community-endpoints.ts";
import { UpstreamError } from "@shared/error.ts";
import type { ModelHealthRow } from "@shared/model-health.ts";
import { readResponseText } from "@shared/response-bytes.ts";
import { getModelStats } from "@shared/utils/model-stats.ts";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import type { Env } from "@/env.ts";
import {
    type GenerationModelRegistry,
    getGenerationModelRegistry,
} from "../model-registry.ts";

// Public read token for the anonymous, read-only pipes. Kept server-side:
// docs/public-stats.md points callers at our routes, not at Tinybird.
const MODEL_ROUTE_HEALTH_URL =
    "https://api.europe-west2.gcp.tinybird.co/v0/pipes/model_route_health.json?token=p.eyJ1IjogImFjYTYzZjc5LThjNTYtNDhlNC05NWJjLWEyYmFjMTY0NmJkMyIsICJpZCI6ICI5ZWZmMGM3Ni1kOTZkLTQwYjgtYWQwOC1mNDFlMmRiYjBmYTIiLCAiaG9zdCI6ICJnY3AtZXVyb3BlLXdlc3QyIn0.6VnVkAQ5h_fkcDZVDUoU38dzTxaw0xo3DnmKkhECbA8";

// One rollup row per model plus one row per route is a few hundred KB, so
// 2 MiB bounds a runaway pipe without rejecting a legitimate response.
const MAX_MODEL_STATUS_BYTES = 2 * 1024 * 1024;

async function fetchHealthRows(url: URL): Promise<ModelHealthRow[]> {
    const upstream = await fetch(url, {
        cf: { cacheTtl: 60, cacheEverything: true },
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

// Community discovery uses its bounded 50-request sample.
export function fetchCatalogHealthRows(): Promise<ModelHealthRow[]> {
    const url = new URL(MODEL_ROUTE_HEALTH_URL);
    url.pathname = "/v0/pipes/model_catalog_health.json";
    return fetchHealthRows(url);
}

// Official models and agents retain their existing 24-hour health display.
export function fetchModelHealthRows(): Promise<ModelHealthRow[]> {
    const url = new URL(MODEL_ROUTE_HEALTH_URL);
    url.pathname = "/v0/pipes/model_health_24h.json";
    return fetchHealthRows(url);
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

// Exists only for the shared edge cache: Tinybird runs the query on every
// call, so browsers in one colo share one query per minute instead of each
// paying for a 24-hour scan.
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
        const url = new URL(MODEL_ROUTE_HEALTH_URL);
        const traffic = c.req.query("traffic") ?? "all";
        if (traffic !== "all" && traffic !== "regular")
            return c.json({ error: "traffic must be all or regular" }, 400);
        url.searchParams.set("traffic", traffic);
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
            url.searchParams.set("minutes", String(parsed));
        }
        // The route is public and unthrottled, so a slow or redirecting pipe
        // must fail fast instead of pinning the Worker request. The 5s
        // deadline matches fetchHealthRows; redirects are refused because the
        // pipe URL is pinned.
        const upstream = await fetch(url, {
            cf: { cacheTtl: 60, cacheEverything: true },
            redirect: "manual",
            signal: AbortSignal.timeout(5_000),
        });
        const headers = {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=60",
        };
        if (!upstream.ok)
            return new Response(upstream.body, {
                status: upstream.status,
                headers,
            });
        // The success path is filtered before being re-served, so bound the
        // read: a giant response must abort the request instead of buffering.
        const body = JSON.parse(
            await readResponseText(upstream, MAX_MODEL_STATUS_BYTES, (total) =>
                UpstreamError.fromProvider(502, {
                    message: `model_route_health response exceeded ${MAX_MODEL_STATUS_BYTES} bytes after reading ${total}`,
                    requestUrl: url,
                }),
            ),
        ) as {
            data?: { model?: string; model_used?: string }[];
        };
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
        const url = new URL(MODEL_ROUTE_HEALTH_URL);
        url.pathname = `/v0/pipes/${pipe}.json`;
        for (const [name, isValid] of Object.entries(params)) {
            const value = c.req.query(name);
            if (value === undefined) continue;
            if (!isValid(value))
                return c.json({ error: `${name} is invalid` }, 400);
            url.searchParams.set(name, value);
        }
        const upstream = await fetch(url, {
            // Only successes are cached; a negative TTL skips the cache.
            cf: {
                cacheEverything: true,
                cacheTtlByStatus: { "200-299": 300, "300-599": -1 },
            },
        });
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
        const stats = await getModelStats(c.env.KV, c.var.log);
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
