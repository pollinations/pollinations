import { useEffect, useState } from "react";
import * as api from "../lib/api";
import { buildDailyComparison } from "../lib/dailyComparison";
import { currentWeekStart } from "../lib/format";
import { OFFICIAL_APP_VIEWS } from "../lib/officialApps";
import { DEFAULT_WEEKS } from "../lib/range";
import { buildDiscordWeeks, buildStarWeeks } from "../lib/snapshotWeeks";

const RETENTION_WEEKS = 8;

/**
 * Tinybird calls run one at a time on purpose: the weekly pipes are heavy and
 * firing them together trips the workspace rate limit (429).
 */
const SOURCES = [
    { label: "GitHub stars", key: "github", load: api.github },
    { label: "Registrations", key: "registrations", load: api.registrations },
    {
        label: "Daily signups",
        key: "dailyRegistrations",
        load: api.dailyRegistrations,
    },
    { label: "Revenue", key: "revenue", load: api.revenue },
    {
        label: "Daily revenue",
        key: "dailyRevenue",
        load: api.dailyRevenue,
    },
    {
        label: "Health stats",
        key: "health",
        load: (weeks) => api.weekly("health", weeks),
    },
    {
        label: "Usage stats",
        key: "usage",
        load: (weeks) => api.weekly("usage", weeks),
    },
    {
        label: "WAU",
        key: "wau",
        load: async (weeks, { usage }) => {
            // A failed week can leave a partial series. Keep WAU independent
            // in that case, and never substitute approximate user counts.
            if (
                usage?.length !== weeks + 1 ||
                usage.some(
                    (row) =>
                        row.wau == null ||
                        row.wau_all == null ||
                        row.paying_users == null,
                )
            ) {
                return api.weekly("wau", weeks);
            }
            return usage.map((row) => ({
                ...row,
                served_users: row.wau,
                active_users: row.wau_all,
            }));
        },
    },
    {
        label: "Traffic totals",
        key: "trafficTotals",
        load: (weeks) => api.weekly("traffic-totals", weeks),
    },
    {
        label: "Retention",
        key: "retention",
        load: () => api.weekly("retention", RETENTION_WEEKS),
    },
    {
        label: "Agent/MCP usage",
        key: "agentMcpUsage",
        load: (weeks) => api.weekly("agent-mcp-usage", weeks),
    },
    {
        label: "Official apps",
        key: "officialApps",
        load: (weeks) => api.weekly("official-apps", weeks),
    },
    {
        label: "User segments",
        key: "segments",
        load: (weeks) => api.weekly("user-segments", weeks),
    },
    { label: "Activations", key: "activations", load: api.activations },
    {
        label: "App submissions",
        key: "appSubmissions",
        load: api.appSubmissions,
    },
    { label: "Discord members", key: "discord", load: api.discord },
];

export const SOURCE_LABELS = SOURCES.map((source) => source.label);

const REQUIRED = {
    registrations: "D1 (registrations)",
    wau: "Tinybird (WAU)",
    usage: "Tinybird (usage)",
    trafficTotals: "Tinybird (traffic totals)",
    agentMcpUsage: "Tinybird (agent/MCP usage)",
    officialApps: "Tinybird (official apps)",
    revenue: "Revenue (Stripe)",
    dailyRevenue: "Revenue (daily Stripe)",
    dailyRegistrations: "Daily signups (D1 snapshot)",
    // An empty list is indistinguishable from weeks with no submissions
    // unless we name it here.
    appSubmissions: "GitHub (app submissions)",
    discord: "Discord (member snapshots)",
};

function mergeInto(weekMap, rows, project) {
    for (const row of rows ?? []) {
        // weekly_user_segment returns a datetime; every other pipe a date.
        const week = (row.week ?? row.week_start)?.split(" ")[0];
        if (!week) continue;
        weekMap.set(week, {
            ...(weekMap.get(week) || { week }),
            ...project(row),
        });
    }
}

export function useKpiData(weeks = DEFAULT_WEEKS) {
    const [state, setState] = useState({
        loading: true,
        done: [],
        active: SOURCES[0].label,
        missing: [],
        weeklyData: [],
        allWeeks: [],
        retentionData: [],
        github: {},
        dailyComparison: [],
    });

    useEffect(() => {
        let cancelled = false;

        async function load() {
            setState((prev) => ({
                ...prev,
                loading: true,
                done: [],
                active: SOURCES[0].label,
                missing: [],
                weeklyData: [],
                allWeeks: [],
                retentionData: [],
                dailyComparison: [],
                github: {},
                signupsSyncedAt: undefined,
            }));
            const raw = {};
            for (const source of SOURCES) {
                if (cancelled) return;
                setState((prev) => ({ ...prev, active: source.label }));
                raw[source.key] = await source
                    .load(weeks, raw)
                    .catch(() => null);
                if (cancelled) return;

                const missing = Object.entries(REQUIRED)
                    .filter(([key]) => key in raw && !raw[key]?.length)
                    .map(([, label]) => label);

                // Optional sources may be empty, but a failed read is unavailable.
                for (const { key, label } of SOURCES) {
                    if (
                        !(key in REQUIRED) &&
                        key !== "github" &&
                        raw[key] === null
                    ) {
                        missing.push(label);
                    }
                }

                const weekMap = new Map();
                if ("github" in raw && !raw.github?.data?.length) {
                    missing.push("GitHub (star snapshots)");
                }
                mergeInto(
                    weekMap,
                    buildStarWeeks(raw.github?.data ?? []),
                    (row) => ({
                        githubStars: row.githubStars,
                        githubStarGrowth: row.githubStarGrowth,
                    }),
                );
                mergeInto(
                    weekMap,
                    buildDiscordWeeks(raw.discord ?? []),
                    (row) => row,
                );
                mergeInto(weekMap, raw.registrations, (row) => ({
                    registrations: row.registrations,
                    googleSignups: row.google,
                    totalAccounts: row.total_accounts,
                    unbannedAccounts: row.unbanned_accounts,
                    unheldAccounts: row.unheld_accounts,
                }));
                // WAU counts users we actually served. A 402 is an out-of-credit
                // rejection — no provider ran, nothing was billed — so counting it
                // as an active user overstated WAU by roughly half and hid the
                // served base shrinking. The raw figure stays as wauAll, and
                // wauAll − wau is the number of people turned away.
                mergeInto(weekMap, raw.wau, (row) => ({
                    wau: row.served_users,
                    wauAll: row.active_users,
                    payingUsers: row.paying_users,
                    totalRequests: row.served_requests,
                    totalRequestsAll: row.total_requests,
                }));
                mergeInto(weekMap, raw.usage, (row) => ({
                    tokens: row.total_tokens,
                    tokensPerUser: row.tokens_per_user,
                    textRequests: row.served_text_requests,
                    imageRequests: row.served_image_requests,
                    costUsd: row.cost_usd,
                    // Credits actually spent, in USD. Unlike Stripe cash this is
                    // matched to the week's traffic, so it is the revenue side of
                    // gross margin.
                    pollenRevenue: row.revenue_usd,
                    pollenText: row.pollen_text,
                    pollenImage: row.pollen_image,
                    pollenVideo: row.pollen_video,
                    pollenAudio: row.pollen_audio,
                    pollenRealtime: row.pollen_realtime,
                    pollenEmbedding: row.pollen_embedding,
                    pollen3d: row.pollen_3d,
                    pollenCommunity: row.pollen_community,
                    pollenOther: row.pollen_other,
                    paidPollenPct: row.paid_pollen_pct,
                    communityUserPct: row.served_community_user_pct,
                    communityUserPctAll: row.community_user_pct,
                    communityRequestPct: row.community_request_pct,
                    communityAvailability: row.community_availability,
                }));
                // Every traffic group, not just regular: the cost side of cash
                // coverage and the legacy migration row.
                mergeInto(weekMap, raw.trafficTotals, (row) => ({
                    requestsAll: row.total_requests,
                    costUsdAll: row.total_cost_usd,
                    legacyRequests: row.legacy_requests,
                    legacyCostUsd: row.legacy_cost_usd,
                }));
                mergeInto(weekMap, raw.revenue, (row) => ({
                    revenue: row.revenue,
                    packPurchases: row.purchases,
                }));
                mergeInto(weekMap, raw.officialApps, (row) =>
                    Object.fromEntries(
                        OFFICIAL_APP_VIEWS.map(({ key }) => [key, row[key]]),
                    ),
                );
                mergeInto(weekMap, raw.agentMcpUsage, (row) => ({
                    agentRequests: row.agent_requests,
                    agentUsers: row.agent_users,
                    mcpCalls: row.mcp_calls,
                    mcpUsers: row.mcp_users,
                }));
                mergeInto(weekMap, raw.health, (row) => ({
                    availability: row.availability,
                    serverErrors5xx: row.server_errors_5xx,
                    latencyP50: row.latency_p50_ms,
                    latencyP95: row.latency_p95_ms,
                }));
                mergeInto(weekMap, raw.segments, (row) => ({
                    byopUsers: row.byop_users,
                    byopPollen: row.byop_pollen,
                    otherUsers: row.other_users,
                    otherPollen: row.other_pollen,
                    byopUserPct: row.byop_served_user_pct,
                    byopUserPctAll: row.byop_user_pct,
                    byopPollenPct: row.byop_pollen_pct,
                }));
                mergeInto(weekMap, raw.appSubmissions, (row) => ({
                    appSubmissions: row.submitted,
                }));
                // Activations only annotate weeks another source already produced.
                for (const row of raw.activations ?? []) {
                    const existing = weekMap.get(row.week);
                    if (existing) existing.activations = row.activations;
                }

                // Pipes disagree on how far back they reach — registrations and
                // activations run to Oct 2025, the Tinybird pipes only cover the
                // last selected range. The table needs the window every source
                // can fill; the acquisition chart keeps the whole history.
                const allWeeks = [...weekMap.values()].sort((a, b) =>
                    a.week.localeCompare(b.week),
                );
                const weeklyData = allWeeks.slice(-(weeks + 1));

                if (cancelled) return;
                setState((prev) => ({
                    ...prev,
                    loading: source !== SOURCES[SOURCES.length - 1],
                    done: [...prev.done, source.label],
                    missing,
                    weeklyData,
                    allWeeks,
                    retentionData: (raw.retention ?? []).map((row) => ({
                        cohort: row.cohort,
                        users: row.cohort_size,
                        w1: row.w1_retention,
                        w2: row.w2_retention,
                        w3: row.w3_retention,
                        w4: row.w4_retention,
                    })),
                    dailyComparison: buildDailyComparison(
                        raw.dailyRevenue,
                        raw.dailyRegistrations,
                    ),
                    signupsSyncedAt: raw.dailyRegistrations?.[0]?.snapshot_at,
                    github: raw.github ?? {},
                }));
            }
        }

        load();
        return () => {
            cancelled = true;
        };
    }, [weeks]);

    const partialWeekStart = currentWeekStart();
    const fullWeeks = state.weeklyData.filter(
        (week) => week.week !== partialWeekStart,
    );

    return {
        ...state,
        fullWeeks,
        historyWeeks: state.allWeeks.filter(
            (week) => week.week !== partialWeekStart,
        ),
        currentWeek: fullWeeks[fullWeeks.length - 1] || null,
        previousWeek: fullWeeks[fullWeeks.length - 2] || null,
    };
}
