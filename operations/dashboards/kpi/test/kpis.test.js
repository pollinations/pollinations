import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dataWindow } from "../src/lib/chartScale";
import { buildDailyComparison } from "../src/lib/dailyComparison";
import { calcChange, formatValue } from "../src/lib/format";
import {
    KPI_VIEWS,
    KPIS,
    kpiValue,
    kpiView,
    kpiViewById,
    kpiViewId,
    pollenSpendSeries,
} from "../src/lib/kpis";
import { DEFAULT_WEEKS, WEEK_RANGES, weeksFromSearch } from "../src/lib/range";

const community = KPIS.find((row) => row.key === "communityModels");

describe("Zero-based chart axes", () => {
    it("starts positive revenue and count series at zero", () => {
        expect(dataWindow([123, 500]).min).toBe(0);
        expect(dataWindow([6000, 7000]).min).toBe(0);
        expect(dataWindow([10, 10]).min).toBe(0);
        expect(dataWindow([0, 0]).max).toBeGreaterThan(0);
    });
    it("keeps negative margins and zero visible", () => {
        expect(dataWindow([-20, -10]).min).toBeLessThan(-20);
        expect(dataWindow([-20, -10]).max).toBe(0);
        expect(dataWindow([-10, 20]).min).toBeLessThan(-10);
        expect(dataWindow([-10, 20]).max).toBeGreaterThan(20);
    });
});

describe("Official app requests", () => {
    const row = KPIS.find((item) => item.key === "officialApps");
    it("only shows major apps individually while preserving the full total", () => {
        expect(row.views.map(({ key }) => key)).toEqual([
            "officialApp_all",
            "officialApp_cli",
            "officialApp_play",
            "officialApp_openwebui",
        ]);
        const week = {
            officialApp_all: 20,
            officialApp_cli: 4,
            officialApp_play: 5,
            officialApp_openwebui: 6,
            officialApp_playground: 3,
            officialApp_sirius: 2,
        };
        expect(kpiValue(kpiView(row), week)).toBe(20);
        expect(kpiView(row, 4).key).toBe("officialApp_all");
        expect(KPI_VIEWS.some(({ key }) => key === "officialApp_sirius")).toBe(
            false,
        );
    });
    it("defaults to all, switches keys and exposes every view to the graph", () => {
        expect(kpiView(row).key).toBe("officialApp_all");
        const week = {
            officialApp_all: 9,
            officialApp_cli: 4,
            officialApp_play: 5,
        };
        expect([0, 1, 2].map((i) => kpiValue(kpiView(row, i), week))).toEqual([
            9, 4, 5,
        ]);
        for (let i = 0; i < row.views.length; i++) {
            expect(kpiViewById(kpiViewId(row, i)).key).toBe(row.views[i].key);
        }
        expect(kpiValue(kpiView(row), {})).toBeUndefined();
        expect(kpiValue(kpiView(row), { officialApp_all: 0 })).toBe(0);
    });
});

describe("Credit spend by category", () => {
    const row = KPIS.find((item) => item.key === "pollenByCategory");

    it("graphs the top three regular categories by last completed week", () => {
        const weeks = [
            { pollenAudio: 999 },
            {
                pollenText: 20,
                pollenVideo: 40,
                pollenImage: 30,
                pollenAudio: 1,
                pollenCommunity: 1000,
                pollenOther: 2000,
            },
        ];
        expect(pollenSpendSeries(weeks).map(({ key }) => key)).toEqual([
            "pollenVideo",
            "pollenImage",
            "pollenText",
        ]);
        expect(
            pollenSpendSeries(weeks, "pollenCommunity").map(({ key }) => key),
        ).toEqual(["pollenCommunity"]);
    });

    it("does not invent categories for missing data, but keeps zero spend", () => {
        expect(pollenSpendSeries([])).toEqual([]);
        expect(pollenSpendSeries([{}])).toEqual([]);
        expect(
            pollenSpendSeries([{ pollenText: 0 }]).map(({ key }) => key),
        ).toEqual(["pollenText"]);
    });

    it("cycles between categories and makes each available to the graph", () => {
        const week = { pollenText: 120, pollenImage: 80, pollenVideo: 40 };
        expect([0, 1, 2].map((i) => kpiValue(kpiView(row, i), week))).toEqual([
            120, 80, 40,
        ]);
        for (let i = 0; i < row.views.length; i++) {
            expect(kpiViewById(kpiViewId(row, i)).key).toBe(row.views[i].key);
        }
        expect(kpiView(row, row.views.length).key).toBe("pollenText");
    });

    it("keeps community separate and missing data distinct from zero spend", () => {
        const view = kpiView(row, 0);
        expect(kpiValue(view, { pollenText: 20, pollenCommunity: 200 })).toBe(
            20,
        );
        expect(formatValue(kpiValue(view, {}), view.format)).toBe("—");
        expect(
            formatValue(kpiValue(view, { pollenText: 0 }), view.format),
        ).toBe("$0");
    });

    it("shows a drop to zero as -100%, without inventing growth from zero or missing data", () => {
        expect(calcChange(0, 10)).toBe(-100);
        expect(calcChange(15, 10)).toBe(50);
        expect(calcChange(10, 0)).toBeNull();
        expect(calcChange(undefined, 10)).toBeNull();
    });
});

describe("agent and MCP KPI rows", () => {
    it("labels the agent volume as observed runs and explains historical coverage", () => {
        const row = KPIS.find((item) => item.key === "agentUsage");
        expect(kpiView(row, 0).name).toBe("Agents · observed runs");
        for (const view of row.views) {
            expect(view.tooltip).toContain("recorded internal model/tool call");
            expect(view.tooltip).toContain("Aug 24, 2026");
        }
    });

    it.each([
        ["agentUsage", "agentRequests", "agentUsers"],
        ["mcpUsage", "mcpCalls", "mcpUsers"],
    ])("keeps %s in one switchable row", (key, volume, users) => {
        const row = KPIS.find((item) => item.key === key);
        expect(row.views).toHaveLength(2);
        const week = { [volume]: 410, [users]: 12 };
        expect(kpiValue(kpiView(row, 0), week)).toBe(410);
        expect(kpiValue(kpiView(row, 1), week)).toBe(12);
        expect(kpiValue(kpiView(row, 2), week)).toBe(410);
        for (const index of [0, 1]) {
            const view = kpiView(row, index);
            expect(formatValue(kpiValue(view, {}), view.format)).toBe("—");
            expect(
                formatValue(kpiValue(view, { [view.key]: null }), view.format),
            ).toBe("—");
            expect(
                formatValue(kpiValue(view, { [view.key]: 0 }), view.format),
            ).toBe("0");
        }
    });
});

describe("dashboard time range", () => {
    it("defaults to 12 weeks and accepts the supported 20-week view", () => {
        expect(DEFAULT_WEEKS).toBe(12);
        expect(WEEK_RANGES).toEqual([12, 20]);
        expect(weeksFromSearch("")).toBe(12);
        expect(weeksFromSearch("?weeks=20")).toBe(20);
    });

    it("ignores unsupported or malformed URL values", () => {
        expect(weeksFromSearch("?weeks=52")).toBe(12);
        expect(weeksFromSearch("?weeks=nope")).toBe(12);
    });
});

describe("daily week comparison", () => {
    it("shows the full previous week and leaves future days blank for both metrics", () => {
        const rows = [
            { date: "2026-08-31", revenue: 289.15 },
            { date: "2026-09-01", revenue: 364.94 },
            { date: "2026-09-02", revenue: 215.24 },
            { date: "2026-09-06", revenue: 514.88 },
            { date: "2026-09-07", revenue: 342.63 },
            { date: "2026-09-08", revenue: 356.27 },
        ];

        expect(
            buildDailyComparison(
                rows,
                [
                    {
                        date: "2026-09-06",
                        registrations: 91,
                        snapshot_at: "2026-09-09T03:00:00Z",
                    },
                    {
                        date: "2026-09-08",
                        registrations: 102,
                        snapshot_at: "2026-09-09T03:00:00Z",
                    },
                ],
                new Date("2026-09-09T12:00:00Z"),
            ),
        ).toEqual([
            {
                week: "2026-09-07",
                day: "Mon",
                currentRevenue: 342.63,
                previousRevenue: 289.15,
                currentSignups: 0,
                previousSignups: 0,
            },
            {
                week: "2026-09-08",
                day: "Tue",
                currentRevenue: 356.27,
                previousRevenue: 364.94,
                currentSignups: 102,
                previousSignups: 0,
            },
            {
                week: "2026-09-09",
                day: "Wed",
                currentRevenue: 0,
                previousRevenue: 215.24,
                currentSignups: 0,
                previousSignups: 0,
            },
            {
                week: "2026-09-10",
                day: "Thu",
                currentRevenue: null,
                previousRevenue: 0,
                currentSignups: null,
                previousSignups: 0,
            },
            {
                week: "2026-09-11",
                day: "Fri",
                currentRevenue: null,
                previousRevenue: 0,
                currentSignups: null,
                previousSignups: 0,
            },
            {
                week: "2026-09-12",
                day: "Sat",
                currentRevenue: null,
                previousRevenue: 0,
                currentSignups: null,
                previousSignups: 0,
            },
            {
                week: "2026-09-13",
                day: "Sun",
                currentRevenue: null,
                previousRevenue: 514.88,
                currentSignups: null,
                previousSignups: 91,
            },
        ]);
    });

    it("does not turn unavailable or stale data into zeroes", () => {
        const days = buildDailyComparison(
            null,
            [
                {
                    date: "2026-09-07",
                    registrations: 80,
                    snapshot_at: "2026-09-08T03:00:00Z",
                },
            ],
            new Date("2026-09-09T12:00:00Z"),
        );
        expect(
            days.every(
                (day) =>
                    day.currentRevenue === null && day.previousRevenue === null,
            ),
        ).toBe(true);
        expect(days[0].currentSignups).toBe(80);
        expect(days[2].currentSignups).toBeNull();
        expect(buildDailyComparison([], null)[0].previousSignups).toBeNull();
    });

    it("resets on Monday in UTC and completes all seven days on Sunday", () => {
        const monday = buildDailyComparison(
            [],
            null,
            new Date("2026-01-05T00:01:00Z"),
        );
        expect(monday[0].week).toBe("2026-01-05");
        expect(monday.map((day) => day.currentRevenue)).toEqual([
            0,
            null,
            null,
            null,
            null,
            null,
            null,
        ]);
        const sunday = buildDailyComparison(
            [],
            null,
            new Date("2026-01-04T23:59:00Z"),
        );
        expect(sunday[0].week).toBe("2025-12-29");
        expect(sunday.every((day) => day.currentRevenue === 0)).toBe(true);
    });
});

// One week as the dashboard sees it, after useKpiData maps the usage pipe.
const week = {
    week: "2026-08-10",
    communityUserPct: 12.4,
    communityRequestPct: 3.6,
    communityAvailability: 98.75,
};

describe("community models row", () => {
    it("cycles through all three views and back", () => {
        const names = [0, 1, 2, 3].map((i) => kpiView(community, i).name);
        expect(names).toEqual([
            "Community models · users",
            "Community models · requests",
            "Community models · availability",
            "Community models · users",
        ]);
    });

    it("reads a different field in each view", () => {
        const values = [0, 1, 2].map((i) =>
            kpiValue(kpiView(community, i), week),
        );
        expect(values).toEqual([12.4, 3.6, 98.75]);
    });

    it("formats every view as a percentage", () => {
        const shown = [0, 1, 2].map((i) => {
            const view = kpiView(community, i);
            return formatValue(kpiValue(view, week), view.format);
        });
        expect(shown).toEqual(["12%", "4%", "98.75%"]);
    });

    it("gives each view its own tooltip naming the 4xx treatment", () => {
        const tooltips = community.views.map((view) => view.tooltip);
        expect(new Set(tooltips).size).toBe(3);
        for (const tooltip of tooltips) expect(tooltip).toMatch(/4xx/);
    });

    it("reads as missing, not zero, before the pipe ships the fields", () => {
        const before = { week: "2026-05-04" };
        for (const index of [0, 1, 2]) {
            const view = kpiView(community, index);
            expect(kpiValue(view, before)).toBeUndefined();
            expect(formatValue(kpiValue(view, before), view.format)).toBe("—");
        }
    });
});

const availability = KPIS.find((row) => row.key === "availability");
const healthWeek = {
    availability: 99.12,
    serverErrors5xx: 36691,
};

describe("service availability row", () => {
    it("leads with normalized failures and keeps precise availability", () => {
        expect([0, 1, 2].map((i) => kpiView(availability, i).name)).toEqual([
            "Server errors / 1K",
            "Service availability",
            "5xx errors",
        ]);
        expect(kpiView(availability, 0).lowerIsBetter).toBe(true);
        expect(kpiView(availability, 1).lowerIsBetter).toBeUndefined();
        expect(kpiView(availability, 2).lowerIsBetter).toBe(true);
        expect(
            [0, 1, 2].map((i) => {
                const view = kpiView(availability, i);
                return formatValue(kpiValue(view, healthWeek), view.format);
            }),
        ).toEqual(["8.8 / 1K", "99.12%", "36,691"]);
    });

    it("keeps community traffic out of the service-health population", () => {
        const regularPipe = readFileSync(
            new URL(
                "../../../../enter.pollinations.ai/observability/endpoints/weekly_health_stats.pipe",
                import.meta.url,
            ),
            "utf8",
        );
        const communityPipe = readFileSync(
            new URL(
                "../../../../enter.pollinations.ai/observability/endpoints/weekly_usage_stats.pipe",
                import.meta.url,
            ),
            "utf8",
        );

        expect(regularPipe).toContain("AND model_provider_used != 'community'");
        expect(communityPipe).toContain("model_provider_used = 'community'");
    });

    it("does not invent a failure rate when health data is missing", () => {
        const view = kpiView(availability, 0);
        expect(kpiValue(view, {})).toBeNull();
        expect(formatValue(kpiValue(view, {}), view.format)).toBe("—");
    });
});

describe("explorer view list", () => {
    it("offers every view of every row, not one per row", () => {
        const expected = KPIS.reduce(
            (total, row) => total + (row.views?.length ?? 1),
            0,
        );
        expect(KPI_VIEWS).toHaveLength(expected);
        expect(KPI_VIEWS.length).toBeGreaterThan(KPIS.length);
    });

    it("gives each view a unique id that resolves back to it", () => {
        const ids = KPI_VIEWS.map((view) => view.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const view of KPI_VIEWS)
            expect(kpiViewById(view.id).name).toBe(view.name);
    });

    it("lists all three community variants separately", () => {
        const names = KPI_VIEWS.filter((view) =>
            view.id.startsWith("communityModels:"),
        ).map((view) => view.name);
        expect(names).toEqual([
            "Community models · users",
            "Community models · requests",
            "Community models · availability",
        ]);
    });

    it("sends a cycled table row to the variant it is showing", () => {
        // The table's graph button passes kpiViewId(row, index); index 2 on the
        // community row must land on availability, not back on users.
        expect(kpiViewById(kpiViewId(community, 2)).name).toBe(
            "Community models · availability",
        );
        expect(kpiViewById(kpiViewId(community, 4)).name).toBe(
            "Community models · requests",
        );
    });

    it("falls back to the first view for an unknown id", () => {
        expect(kpiViewById("nope:9").id).toBe(KPI_VIEWS[0].id);
    });
});

const margin = KPIS.find((row) => row.key === "grossMargin");
const coverage = KPIS.find((row) => row.key === "cashCoverage");
const revenue = KPIS.find((row) => row.key === "revenue");
const paidPollenShare = KPIS.find((row) => row.key === "paidPollenPct");

// A real week from prod (2026-08-10), trimmed to the fields these rows read.
const marginWeek = {
    week: "2026-08-10",
    pollenRevenue: 3469,
    costUsd: 3740,
    revenue: 2278,
};

describe("revenue row", () => {
    it("cycles between revenue, balance spent, and ARPA", () => {
        expect([0, 1, 2].map((i) => kpiView(revenue, i).name)).toEqual([
            "Revenue",
            "Balance spent",
            "ARPA",
        ]);
        expect(
            [0, 1, 2].map((i) =>
                kpiValue(kpiView(revenue, i), {
                    revenue: 2278,
                    pollenRevenue: 3469,
                    wau: 3352,
                }),
            ),
        ).toEqual([2278, 3469, 2278 / 3352]);
    });
});

describe("Google signups row", () => {
    const google = KPIS.find((row) => row.key === "googleSignups");
    it("shows the count and its share of registrations", () => {
        const week = { registrations: 400, googleSignups: 100 };
        const shown = [0, 1].map((i) => {
            const view = kpiView(google, i);
            return formatValue(kpiValue(view, week), view.format);
        });
        expect(shown).toEqual(["100", "25%"]);
    });

    it("reads as missing, not zero, before the pipe ships the field", () => {
        for (const index of [0, 1]) {
            const view = kpiView(google, index);
            expect(formatValue(kpiValue(view, { registrations: 400 }))).toBe(
                "—",
            );
        }
    });
});

describe("Paid share of spend", () => {
    it("is a precise percent KPI available to the history graph", () => {
        expect(
            formatValue(
                kpiValue(paidPollenShare, { paidPollenPct: 33.9 }),
                paidPollenShare.format,
            ),
        ).toBe("33.90%");
        expect(kpiViewById("paidPollenPct:0")).toMatchObject({
            name: "Paid share of spend",
            category: "Revenue",
        });
    });
});

describe("gross margin row", () => {
    it("measures usage revenue against cost, not Stripe cash", () => {
        // Stripe cash that week was 2278 — using it would read −64%.
        expect(kpiValue(margin, marginWeek)).toBeCloseTo(-7.81, 1);
    });

    it("blanks a week with no credits spent rather than reading zero", () => {
        expect(kpiValue(margin, { pollenRevenue: 0, costUsd: 10 })).toBeNull();
    });
});

describe("cash coverage row", () => {
    it("compares Stripe cash against compute cost across all traffic", () => {
        // Regular-only cost (3740) would read 60.91% and hide legacy compute.
        expect(
            kpiValue(coverage, { ...marginWeek, costUsdAll: 4556 }),
        ).toBeCloseTo(50, 0);
    });

    it("blanks a week with no cost rather than dividing by zero", () => {
        expect(kpiValue(coverage, { revenue: 100, costUsdAll: 0 })).toBeNull();
    });
});

describe("legacy row", () => {
    const legacy = KPIS.find((row) => row.key === "legacyRequests");
    const week = {
        legacyRequests: 4_445_921,
        requestsAll: 7_621_720,
        legacyCostUsd: 120,
    };

    it("cycles requests, share of all requests, and compute cost", () => {
        expect(
            [0, 1, 2].map((i) => kpiValue(kpiView(legacy, i), week)),
        ).toEqual([4_445_921, (4_445_921 / 7_621_720) * 100, 120]);
    });

    it("counts a falling legacy share as progress", () => {
        expect(kpiView(legacy, 1).lowerIsBetter).toBe(true);
    });
});

const wau = KPIS.find((row) => row.key === "wau");
const turnedAway = KPIS.find((row) => row.key === "turnedAway");
const byop = KPIS.find((row) => row.key === "byopUserPct");

// Week of 2026-08-10 as the pipes now report it.
const rejectionWeek = {
    week: "2026-08-10",
    wau: 3352,
    wauAll: 6859,
    byopUserPct: 11.1,
    byopUserPctAll: 15.0,
};

it("keeps exact user counts identical in the usage and fallback pipes", () => {
    function counts(pipe) {
        const path = new URL(
            `../../../../enter.pollinations.ai/observability/endpoints/${pipe}.pipe`,
            import.meta.url,
        );
        const sql = readFileSync(path, "utf8").replace(/\s+/g, " ");
        return Object.fromEntries(
            Array.from(
                sql.matchAll(/(uniqExactIf\([^)]*\)) AS (\w+)/g),
                ([, expression, name]) => [name, expression],
            ),
        );
    }

    const usage = counts("weekly_usage_stats");
    const fallback = counts("weekly_active_users");
    expect(usage).toMatchObject({
        wau: fallback.served_users,
        wau_all: fallback.active_users,
        paying_users: fallback.paying_users,
    });
});

describe("402 rejections", () => {
    it("defaults WAU to served users, not everyone who knocked", () => {
        expect(kpiValue(kpiView(wau, 0), rejectionWeek)).toBe(3352);
    });

    it("cycles to the raw figure the dashboard used to show", () => {
        const view = kpiView(wau, 1);
        expect(view.name).toBe("WAU · incl. rejected");
        expect(kpiValue(view, rejectionWeek)).toBe(6859);
    });

    it("reports the gap as its own row", () => {
        expect(kpiValue(turnedAway, rejectionWeek)).toBe(3507);
    });

    it("cycles BYOP share between served and raw", () => {
        expect(kpiValue(kpiView(byop, 0), rejectionWeek)).toBe(11.1);
        expect(kpiValue(kpiView(byop, 1), rejectionWeek)).toBe(15.0);
    });

    it("offers both WAU variants in the explorer", () => {
        const names = KPI_VIEWS.filter((v) => v.id.startsWith("wau:")).map(
            (v) => v.name,
        );
        expect(names).toEqual(["WAU", "WAU · incl. rejected"]);
    });
});
