import { OFFICIAL_APP_VIEWS } from "./officialApps";

// Usage revenue against compute cost: same traffic, same week, so the ratio is
// a unit economic. Stripe cash is a different question — see coverage().
const margin = (week) =>
    week.pollenRevenue > 0
        ? ((week.pollenRevenue - week.costUsd) / week.pollenRevenue) * 100
        : null;

// Cash in against cost incurred. The two are not matched — packs are bought in
// one week and burned over later ones — so this is a coverage ratio, not margin.
// Cash is company-wide, so the cost side covers every traffic group but abuse.
const coverage = (week) =>
    week.costUsdAll > 0 && Number.isFinite(week.revenue)
        ? (week.revenue / week.costUsdAll) * 100
        : null;

const failuresPerThousand = (availability) =>
    Number.isFinite(availability) ? (100 - availability) * 10 : null;

// The KPI catalogue. Rows with `views` are the same measure in another
// unit or quantity and cycle in place; the rest have a single definition.
export const KPIS = [
    {
        key: "registrations",
        name: "New registrations",
        category: "Acquisition",
        tooltip:
            "Count of new user accounts created during the week. Source: D1 database (user.created_at)",
    },
    {
        key: "googleSignups",
        category: "Acquisition",
        views: [
            {
                name: "Google signups",
                tooltip:
                    "New registrations whose first account is Google: they signed up with Google, not GitHub. Discord can only be connected later. Google sign-in launched 2026-10-20. Source: D1 (account) via Tinybird (kpi_registrations).",
            },
            {
                name: "Google signup share",
                format: "percent",
                calc: (w) => (w.googleSignups / w.registrations) * 100,
                tooltip:
                    "Google signups / new registrations × 100. The rest signed up with GitHub.",
            },
        ],
    },
    {
        key: "activations",
        category: "Acquisition",
        views: [
            {
                name: "Activated (D7)",
                tooltip:
                    "Users who made their first regular API request within 7 days of registration. Source: D1 + Tinybird (generation_event_v2)",
            },
            {
                name: "D7 activation rate",
                format: "percent",
                calc: (w) => (w.activations / w.registrations) * 100,
                tooltip:
                    "Activated users / new registrations × 100. What share of signups become real users within 7 days.",
            },
        ],
    },
    {
        key: "wau",
        category: "Usage",
        views: [
            {
                name: "WAU",
                tooltip:
                    "Unique users we served this week — at least one request that was not rejected for insufficient balance. A 402 never reaches a provider and is never billed, so it does not make someone an active user. Source: Tinybird (weekly_active_users).",
            },
            {
                key: "wauAll",
                name: "WAU · incl. rejected",
                tooltip:
                    "Every unique user who sent a request, including those whose only requests came back 402 for insufficient balance. This is the figure the dashboard showed before; it runs roughly twice the served count and has stayed flat while the served base halved.",
            },
        ],
    },
    {
        key: "turnedAway",
        name: "Turned away",
        category: "Usage",
        calc: (w) => w.wauAll - w.wau,
        tooltip:
            "Users whose every request this week was rejected for insufficient balance (WAU incl. rejected − WAU).",
    },
    {
        key: "tokens",
        category: "Usage",
        format: "compact",
        views: [
            {
                name: "Total tokens",
                tooltip:
                    "Sum of prompt + completion tokens consumed. Source: Tinybird (weekly_usage_stats)",
            },
            {
                name: "Tokens/user",
                calc: (w) => w.tokens / w.wau,
                tooltip:
                    "Total tokens / WAU. Usage depth — how much each active user consumes on average.",
            },
        ],
    },
    {
        key: "revenue",
        category: "Revenue",
        format: "currency",
        views: [
            {
                name: "Revenue",
                tooltip:
                    "Gross USD from balance top-ups. Source: Stripe checkout events in Tinybird.",
            },
            {
                key: "pollenRevenue",
                name: "Balance spent",
                tooltip:
                    "US dollars spent on generation requests this week across paid and Quest balances. Source: Tinybird (weekly_usage_stats).",
            },
            {
                name: "ARPA",
                calc: (w) => w.revenue / w.wau,
                tooltip:
                    "Weekly revenue / WAU. Average revenue per active user — monetization efficiency.",
            },
        ],
    },
    {
        key: "pollenByCategory",
        category: "Usage",
        format: "currency",
        views: [
            ["pollenText", "Text"],
            ["pollenImage", "Image"],
            ["pollenVideo", "Video"],
            ["pollenAudio", "Audio"],
            ["pollenRealtime", "Realtime"],
            ["pollenEmbedding", "Embeddings"],
            ["pollen3d", "3D"],
            ["pollenCommunity", "Community"],
            ["pollenOther", "Tools / other"],
        ].map(([key, label]) => ({
            key,
            label,
            name: `Spend · ${label}`,
            tooltip:
                "US dollars spent from paid and Quest balances on successful billed final requests. Whole-request spend, not Stripe cash revenue or provider cost. Categories use recorded output usage and endpoint: video takes priority over audio, then image, then text; realtime, embeddings and 3D are separate. Community-served requests are in Community only. Tools / other includes MCP. Source: Tinybird (weekly_usage_stats).",
        })),
    },
    {
        key: "legacyRequests",
        category: "Usage",
        // Migration progress: less legacy traffic is the goal.
        lowerIsBetter: true,
        views: [
            {
                name: "Legacy · requests",
                format: "compact",
                tooltip:
                    "Requests through the two legacy API bridges this week. Legacy is excluded from every other usage row. Source: Tinybird (weekly_traffic_totals).",
            },
            {
                name: "Legacy · share of requests",
                format: "percent",
                calc: (w) => (w.legacyRequests / w.requestsAll) * 100,
                tooltip:
                    "Legacy requests / all requests (regular, legacy, operations and dev) × 100. The migration trend: falls as legacy callers move to the current API.",
            },
            {
                key: "legacyCostUsd",
                name: "Legacy · compute cost",
                format: "currency",
                tooltip:
                    "Legacy is free for callers; this is what the requests cost us to serve, from the registry rate cards. Included in cash coverage, excluded from gross margin.",
            },
        ],
    },
    {
        key: "packPurchases",
        category: "Revenue",
        views: [
            {
                name: "Pack purchases",
                tooltip:
                    "Completed balance top-ups this week. Source: Stripe checkout events in Tinybird.",
            },
            {
                name: "Purchase rate",
                format: "percent",
                calc: (w) => (w.packPurchases / w.wau) * 100,
                tooltip:
                    "Pack purchases / WAU × 100. Share of active users who bought a pack this week.",
            },
        ],
    },
    {
        key: "newPayers",
        name: "New Stripe payers",
        category: "Revenue",
        tooltip:
            "Unique users making their first recorded successful live Stripe payment in this UTC week, regardless of signup date. Searches all recorded Stripe history (since January 2026), not just the selected range. Repeat payments, test payments, zero-value payments and events without a user ID are excluded. Previous Polar payments do not disqualify a user. This counts first payments, not payments remaining after refunds.",
    },
    {
        key: "paidPollenPct",
        name: "Paid share of spend",
        category: "Revenue",
        format: "percentPrecise",
        tooltip:
            "Paid balance spent / total balance spent × 100. Tracks how much generation consumption is funded by purchased credit. Source: Tinybird (weekly_usage_stats).",
    },
    {
        key: "grossMargin",
        name: "Gross margin",
        category: "Efficiency",
        format: "percent",
        calc: margin,
        tooltip:
            "(Balance spent − compute cost) / balance spent × 100. Balance spent covers the same traffic as compute cost and includes both paid and Quest balances. Cost is modelled from the registry rate cards, not from invoices, and vendor credits are ignored: a provider we are billed for in grant dollars still counts at list price. Self-hosted GPU is charged per request, so idle fleet capacity is not in it.",
    },
    {
        key: "cashCoverage",
        name: "Cash coverage",
        category: "Efficiency",
        format: "percent",
        calc: coverage,
        tooltip:
            "Stripe pack revenue / compute cost × 100. Above 100%, the packs sold this week pay for the week's compute. Cost covers all traffic — regular, legacy, operations and dev — because cash is company-wide; attack accounts are left out. Not a margin: packs are bought once and burned over later weeks, so this bounces with purchase timing. Stripe fees are not deducted. Source: Tinybird (weekly_traffic_totals).",
    },
    {
        key: "availability",
        category: "Health",
        views: [
            {
                name: "Server errors / 1K",
                format: "perThousand",
                lowerIsBetter: true,
                calc: (w) => failuresPerThousand(w.availability),
                tooltip:
                    "Non-community 5xx / (2xx + 5xx) × 1,000. A normalized failure rate that stays comparable as traffic changes. Community models have a separate KPI; user errors (4xx) are excluded.",
            },
            {
                name: "Service availability",
                format: "percentPrecise",
                tooltip:
                    "Non-community 2xx / (2xx + 5xx) × 100. Community models have a separate availability KPI; user errors (4xx) are excluded because they do not indicate service downtime.",
            },
            {
                name: "5xx errors",
                lowerIsBetter: true,
                calc: (w) => w.serverErrors5xx,
                tooltip:
                    "Non-community server errors behind the availability figure. Community-model errors are excluded and reported separately.",
            },
        ],
    },
    {
        key: "byopUserPct",
        category: "Segments",
        format: "percent",
        views: [
            {
                name: "BYOP user %",
                tooltip:
                    "Share of served users on BYOP keys. Users whose only requests were rejected for insufficient balance are excluded from both sides.",
            },
            {
                key: "byopUserPctAll",
                name: "BYOP user % · incl. rejected",
                tooltip:
                    "The same share counting users whose every request came back 402. Requests on BYOP keys are rejected for insufficient balance more often, so this reads several points higher.",
            },
        ],
    },
    {
        key: "byopPollenPct",
        name: "BYOP share of spend",
        category: "Segments",
        format: "percent",
        tooltip: "Share of balance spent through Pollinations Pay.",
    },
    {
        key: "communityModels",
        category: "Ecosystem",
        format: "percent",
        views: [
            {
                key: "communityUserPct",
                name: "Community models · users",
                tooltip:
                    "Unique users making at least one final community-model request / WAU × 100. Both sides exclude users rejected for insufficient balance, so this is a share of people we served. Other 4xx and 5xx still count on the numerator. Managed agents are community endpoints too, so their callers are included until agent attribution exists.",
            },
            {
                key: "communityRequestPct",
                name: "Community models · requests",
                tooltip:
                    "Successful (2xx) final community-model requests / all successful (2xx) final requests × 100. 4xx and 5xx are excluded from both sides. Final rows only, so a fallback-rescued request counts once, as one success. Includes top-level managed-agent runs until agent attribution exists.",
            },
            {
                key: "communityAvailability",
                name: "Community models · availability",
                format: "percentPrecise",
                tooltip:
                    "Community-model 2xx / (2xx + 5xx) × 100. 4xx is excluded from the denominator — auth, balance, rate-limit and bad-input errors are the caller's, not an endpoint being down. Includes top-level managed-agent runs until agent attribution exists.",
            },
        ],
    },
    {
        key: "officialApps",
        category: "Ecosystem",
        views: OFFICIAL_APP_VIEWS,
    },
    {
        key: "agentUsage",
        category: "Ecosystem",
        views: [
            {
                key: "agentRequests",
                name: "Agents · observed runs",
                tooltip:
                    "Distinct top-level agent runs with at least one recorded internal model/tool call, linked by the verified run token's parent request ID. All outcomes count. Excludes ordinary community models, nested runs, cache hits, and runs with no recorded child call. Comparable history starts Aug 24, 2026; earlier weeks show —. Source: Tinybird (weekly_agent_mcp_usage).",
            },
            {
                key: "agentUsers",
                name: "Agents · unique users",
                tooltip:
                    "Distinct authenticated users of observed top-level agent runs, deduplicated across agents. Only runs with a recorded internal model/tool call are covered; excludes ordinary community models, nested runs, and cache hits. Comparable history starts Aug 24, 2026; earlier weeks show —.",
            },
        ],
    },
    {
        key: "mcpUsage",
        category: "Ecosystem",
        views: [
            {
                key: "mcpCalls",
                name: "MCP · recorded calls",
                tooltip:
                    "Recorded MCP tool calls through Gen: Exa, FFmpeg, Computer, and Composio. Includes calls inside agents and recorded errors. Excludes Pollinations' own MCP server, discovery calls, and failures before a usage receipt. Not total MCP traffic. Source: Tinybird (weekly_agent_mcp_usage).",
            },
            {
                key: "mcpUsers",
                name: "MCP · unique users",
                tooltip:
                    "Distinct authenticated users of recorded MCP tool calls, deduplicated across Exa, FFmpeg, Computer, and Composio. Includes calls inside agents. Pollinations' own MCP server and discovery calls are not covered.",
            },
        ],
    },
    {
        key: "githubStarGrowth",
        category: "Community",
        views: [
            {
                name: "GitHub stars · weekly growth",
                tooltip:
                    "Net change between daily Monday snapshots (UTC), including unstars. Current week compares Monday with the latest daily snapshot. Missing boundaries stay blank; history starts when collection begins.",
            },
            {
                key: "githubStars",
                name: "GitHub stars · total",
                tooltip:
                    "Observed total at the next Monday snapshot; current week uses the latest daily snapshot. Collection runs daily near 00:17 UTC, subject to GitHub Actions scheduling delays.",
            },
        ],
    },
    {
        key: "discordMemberGrowth",
        category: "Community",
        views: [
            {
                name: "Discord · net new members",
                tooltip:
                    "Net change in Discord server members between daily Monday snapshots (UTC), so leavers are subtracted. Current week compares Monday with the latest daily snapshot. Missing boundaries stay blank. Source: Discord's public invite counts, collected daily near 00:17 UTC since 10 Dec 2026. Earlier weeks (from Sep 2024) are estimates: current members' join dates, corrected for members who left since, calibrated to 26 archived invite-page totals (Wayback Machine).",
            },
            {
                key: "discordMembers",
                name: "Discord · members",
                tooltip:
                    "Approximate member count at the next Monday snapshot; current week uses the latest daily snapshot. Before 10 Dec 2026 the count is estimated (see net new members).",
            },
            {
                key: "discordOnline",
                name: "Discord · online at snapshot",
                tooltip:
                    "Members online when that closing snapshot was taken (Discord's approximate presence count). A single moment near 00:17 UTC, not a weekly active count.",
            },
        ],
    },
    {
        key: "appSubmissions",
        name: "App submissions",
        category: "Community",
        tooltip:
            "Issues opened this week with the APP-SUBMISSION label on pollinations/pollinations. Counted daily near 00:17 UTC, subject to GitHub Actions scheduling delays, so the current week can be a day behind.",
    },
];

export function kpiValue(kpi, week) {
    return kpi.calc ? kpi.calc(week) : week[kpi.key];
}

export const POLLEN_CATEGORIES = KPIS.find(
    (row) => row.key === "pollenByCategory",
).views;

export function pollenSpendSeries(weeks, selected = "top") {
    if (selected !== "top")
        return POLLEN_CATEGORIES.filter((view) => view.key === selected);
    const latest = weeks.at(-1) ?? {};
    return POLLEN_CATEGORIES.filter(
        ({ key }) =>
            key !== "pollenCommunity" &&
            key !== "pollenOther" &&
            Number.isFinite(latest[key]),
    )
        .sort((a, b) => latest[b.key] - latest[a.key])
        .slice(0, 3);
}

/** The active definition of a row, given how many times it has been cycled. */
export function kpiView(row, index = 0) {
    return row.views ? { ...row, ...row.views[index % row.views.length] } : row;
}

/** The id the explorer uses to name one specific view of one row. */
export function kpiViewId(row, index = 0) {
    return `${row.key}:${row.views ? index % row.views.length : 0}`;
}

// Every view of every row as its own entry. The table cycles units in place to
// stay compact; the graph has room to list them all, so a variant is reachable
// there without cycling the table to it first.
export const KPI_VIEWS = KPIS.flatMap((row) =>
    (row.views ?? [null]).map((_, index) => ({
        id: kpiViewId(row, index),
        ...kpiView(row, index),
    })),
);

export function kpiViewById(id) {
    return KPI_VIEWS.find((view) => view.id === id) ?? KPI_VIEWS[0];
}
