import { afterEach, expect, it, vi } from "vitest";
import { kpiRoutes } from "../worker/kpi.ts";

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it.each([
    ["agent-mcp-usage", "weekly_agent_mcp_usage", 200],
    ["agent-mcp-usage", "weekly_agent_mcp_usage", 404],
    ["official-apps", "weekly_official_app_usage", 200],
    ["official-apps", "weekly_official_app_usage", 404],
])(
    "handles %s pipe %s status %s without inventing zeros",
    async (route, pipe, status) => {
        vi.stubGlobal("caches", {
            open: async () => ({
                match: async () => undefined,
                put: async () => {},
            }),
        });
        const row = {
            week: "2026-09-07",
            agent_requests: 2300,
            agent_users: 150,
            mcp_calls: 410,
            mcp_users: 12,
        };
        const upstream = vi.fn(async () =>
            Response.json({ data: [row] }, { status }),
        );
        vi.stubGlobal("fetch", upstream);
        const result = await kpiRoutes.request(
            `https://kpi.test/${route}?weeks_back=0`,
            {},
            {
                TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
                TINYBIRD_READ_TOKEN: "test-only-read-token",
            },
        );
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(upstream.mock.calls[0][0]).toContain(
            `/v0/pipes/${pipe}.json?start_date=`,
        );
        expect(result.status).toBe(status === 200 ? 200 : 503);
        expect((await result.json()).data).toEqual(status === 200 ? [row] : []);
    },
);

it("keeps finished weeks cached for a week and recent weeks for 30 minutes", async () => {
    // Monday: last week ended, but its late events may still be landing.
    vi.useFakeTimers({
        toFake: ["Date"],
        now: new Date("2026-10-12T12:00:00Z"),
    });
    const stored = [];
    vi.stubGlobal("caches", {
        open: async () => ({
            match: async () => undefined,
            put: async (key, response) =>
                stored.push([
                    new URL(key.url).searchParams.get("start_date"),
                    response.headers.get("Cache-Control"),
                ]),
        }),
    });
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ data: [] })),
    );
    await kpiRoutes.request(
        "https://kpi.test/wau?weeks_back=2",
        {},
        {
            TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
            TINYBIRD_READ_TOKEN: "test-only-read-token",
        },
    );
    vi.useRealTimers();
    expect(stored).toEqual([
        ["2026-09-28", "public, max-age=604800"],
        ["2026-10-05", "public, max-age=1800"],
        ["2026-10-12", "public, max-age=1800"],
    ]);
});

it("shares only finished weeks and preserves their original expiry at a cold edge", async () => {
    const now = Date.parse("2026-10-12T12:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now });
    const put = vi.fn(async () => {});
    vi.stubGlobal("caches", {
        open: async () => ({ match: async () => undefined, put }),
    });
    const upstream = vi.fn(async (url) =>
        Response.json({
            data: [{ week: new URL(url).searchParams.get("start_date") }],
        }),
    );
    vi.stubGlobal("fetch", upstream);
    const weeks = {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
    };
    const load = () =>
        kpiRoutes.request(
            "https://kpi.test/wau?weeks_back=2",
            {},
            {
                TINYBIRD_INGEST_URL: "https://tinybird.test",
                KPI_FINISHED_WEEKS: weeks,
            },
        );

    const first = await (await load()).json();
    expect(weeks.get).toHaveBeenCalledTimes(1);
    expect(weeks.put).toHaveBeenCalledTimes(1);
    const [key, json, options] = weeks.put.mock.calls[0];
    expect(key).toBe(put.mock.calls[0][0].url);
    expect(key).toContain(
        "weekly_active_users.json?start_date=2026-09-28&__v=",
    );
    expect(options.expiration).toBe(now / 1000 + 604800);
    expect(JSON.parse(json).data).toEqual([{ week: "2026-09-28" }]);

    vi.setSystemTime(now + 3600000);
    weeks.get.mockResolvedValue(JSON.parse(json));
    upstream.mockClear();
    put.mockClear();
    expect(await (await load()).json()).toEqual(first);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(weeks.put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0][1].headers.get("Cache-Control")).toBe(
        "public, max-age=601200",
    );

    weeks.get.mockResolvedValue({
        data: [{ week: "expired" }],
        expiresAt: Date.now() / 1000,
    });
    upstream.mockClear();
    expect(await (await load()).json()).toEqual(first);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(weeks.put).toHaveBeenCalledTimes(2);
});

it("falls back on KV failures and never stores a failed Tinybird response", async () => {
    vi.useFakeTimers({
        toFake: ["Date"],
        now: new Date("2026-10-13T00:00:00Z"),
    });
    vi.stubGlobal("caches", {
        open: async () => ({
            match: async () => undefined,
            put: async () => {},
        }),
    });
    const upstream = vi
        .fn(async () => Response.json({ data: [] }))
        .mockResolvedValueOnce(new Response("missing", { status: 404 }));
    vi.stubGlobal("fetch", upstream);
    const weeks = {
        get: vi.fn().mockRejectedValue(new Error("KV unavailable")),
        put: vi.fn().mockRejectedValue(new Error("KV unavailable")),
    };
    const load = () =>
        kpiRoutes.request(
            "https://kpi.test/official-apps?weeks_back=1",
            {},
            {
                TINYBIRD_INGEST_URL: "https://tinybird.test",
                KPI_FINISHED_WEEKS: weeks,
            },
        );
    expect((await load()).status).toBe(503);
    expect(weeks.put).not.toHaveBeenCalled();
    const retry = await load();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ data: [] });
    expect(weeks.put).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(4);
});
