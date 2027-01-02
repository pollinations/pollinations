import { HTTPException } from "hono/http-exception";

// Page loads per UTC day for one site, read from Cloudflare's analytics of the
// sites domain when the owner asks. Nothing is stored on our side.
// ponytail: no cache, so all owners share the token's 300 queries per 5
// minutes. Cache per name and claim time if that runs short.
// https://developers.cloudflare.com/analytics/graphql-api/limits/

type SiteStatsEnv = {
    SITES_ANALYTICS_API_TOKEN?: string;
    SITES_ANALYTICS_ZONE_ID?: string;
};

// A freed name can be claimed by someone else. Counting starts this long after
// the claim, so requests to the earlier owner's site stay out while its
// deletion reaches every Cloudflare location.
const CLAIM_MARGIN_MS = 60_000;
const DAY_MS = 86_400_000;

const QUERY = `query ($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    httpRequestsAdaptiveGroups(limit: 100, filter: $filter, orderBy: [date_ASC]) {
      count
      avg { sampleInterval }
      dimensions { date }
    }
  } }
}`;

type StatsResponse = {
    errors?: unknown[] | null;
    data?: {
        viewer: {
            zones: {
                httpRequestsAdaptiveGroups: {
                    count: number;
                    avg: { sampleInterval: number };
                    dimensions: { date: string };
                }[];
            }[];
        };
    } | null;
};

export async function getSiteStats(
    env: SiteStatsEnv,
    host: string,
    claimedAt: Date,
    days: number,
) {
    if (!env.SITES_ANALYTICS_API_TOKEN || !env.SITES_ANALYTICS_ZONE_ID) {
        throw new HTTPException(503, {
            message: "Site statistics are not configured",
        });
    }
    const now = Date.now();
    const today = now - (now % DAY_MS);
    const from = new Date(
        Math.max(
            today - (days - 1) * DAY_MS,
            claimedAt.getTime() + CLAIM_MARGIN_MS,
        ),
    ).toISOString();
    const to = new Date(now).toISOString();
    if (from >= to)
        return { from, to: from, pageLoads: 0, sampled: false, daily: [] };

    const response = await fetch(
        "https://api.cloudflare.com/client/v4/graphql",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.SITES_ANALYTICS_API_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                query: QUERY,
                variables: {
                    zone: env.SITES_ANALYTICS_ZONE_ID,
                    filter: {
                        datetime_geq: from,
                        datetime_lt: to,
                        clientRequestHTTPHost: host,
                        clientRequestHTTPMethodName: "GET",
                        // Sites answer a missing file with index.html and
                        // status 200, so /favicon.ico, /robots.txt or a
                        // scanned /x.php would look like a page. An uploaded
                        // about.html redirects to /about and still counts.
                        // ponytail: also skips routes such as /docs/v1.2.
                        clientRequestPath_notlike: "%.%",
                        requestSource: "eyeball",
                        edgeResponseContentTypeName: "html",
                        edgeResponseStatus: 200,
                    },
                },
            }),
        },
    ).catch(() => null);
    // GraphQL reports most failures, a used-up quota included, with status 200.
    const body = response?.ok
        ? ((await response.json().catch(() => null)) as StatsResponse | null)
        : null;
    const groups = body?.errors?.length
        ? undefined
        : body?.data?.viewer.zones[0]?.httpRequestsAdaptiveGroups;
    if (!groups) {
        throw new HTTPException(502, {
            message:
                "Site statistics are temporarily unavailable. Please try again.",
            cause: { status: response?.status, errors: body?.errors },
        });
    }
    return {
        from,
        to,
        pageLoads: groups.reduce((sum, group) => sum + group.count, 0),
        // Cloudflare already scales sampled counts up to an estimate.
        sampled: groups.some((group) => group.avg.sampleInterval > 1),
        daily: groups.map((group) => ({
            date: group.dimensions.date,
            pageLoads: group.count,
        })),
    };
}
