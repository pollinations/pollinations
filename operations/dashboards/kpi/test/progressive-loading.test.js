import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { SOURCE_LABELS, useKpiData } from "../src/hooks/useKpiData";

let renderer;
afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    vi.unstubAllGlobals();
});

it.each([
    [12, "complete"],
    [20, "complete"],
    [12, "partial"],
    [12, "failed"],
    [12, "missing wau", "wau"],
    [12, "missing wau_all", "wau_all"],
    [12, "missing paying_users", "paying_users"],
    [12, "old cache"],
])(
    "loads exact WAU for %i weeks when usage is %s",
    async (weeks, scenario, field) => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        const usage = Array.from({ length: weeks + 1 }, (_, index) => ({
            week: new Date(Date.UTC(2026, 6, 6 + index * 7))
                .toISOString()
                .slice(0, 10),
            wau: 0,
            wau_all: 7,
            paying_users: 0,
            served_users: 98,
            active_users: 99,
            served_requests: 0,
            total_requests: 10,
            total_tokens: 123,
        }));
        if (scenario === "partial") usage.pop();
        if (field) delete usage.at(-1)[field];
        if (scenario === "old cache") {
            // A finished week can still be cached when the current week is fresh.
            const row = usage[0];
            delete row.wau;
            delete row.wau_all;
            delete row.paying_users;
        }
        const fallback = [{ week: usage[0].week, served_users: 42 }];
        const fetch = vi.fn(async (url) => {
            if (url.includes("/usage?")) {
                return Response.json(
                    { data: usage },
                    { status: scenario === "failed" ? 503 : 200 },
                );
            }
            return Response.json({
                data: url.includes("/wau?") ? fallback : [],
            });
        });
        vi.stubGlobal("fetch", fetch);
        let state;
        function Probe() {
            state = useKpiData(weeks);
            return null;
        }
        await act(async () => {
            renderer = create(createElement(Probe));
        });
        expect(state.done).toEqual(SOURCE_LABELS);
        const wauCalls = fetch.mock.calls.filter(([url]) =>
            url.includes("/wau?"),
        );
        if (scenario === "complete") {
            expect(wauCalls).toHaveLength(0);
            expect(state.weeklyData).toHaveLength(weeks + 1);
            expect(state.weeklyData[0]).toMatchObject({
                wau: 0,
                wauAll: 7,
                payingUsers: 0,
                totalRequests: 0,
                totalRequestsAll: 10,
                tokens: 123,
            });
        } else {
            expect(wauCalls).toHaveLength(1);
            expect(state.weeklyData[0].wau).toBe(42);
        }
    },
);

it("publishes each source, distinguishes pending from failed, and ignores an old range", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const requests = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(
            (url) =>
                new Promise((resolve) => {
                    requests.push({ url, resolve });
                }),
        ),
    );
    let state;
    function Probe({ weeks }) {
        state = useKpiData(weeks);
        return null;
    }
    await act(async () => {
        renderer = create(createElement(Probe, { weeks: 8 }));
    });
    const reply = async (index, body, status = 200) => {
        await act(async () => {
            requests[index].resolve(Response.json(body, { status }));
        });
    };
    expect(requests).toHaveLength(1);
    expect(state.github.stars).toBeUndefined();
    expect(state.missing).toEqual([]);
    await reply(0, { stars: 123, data: [{ date: "2026-09-22", stars: 123 }] });
    expect(state.github.stars).toBe(123);
    expect(state.loading).toBe(true);
    expect(requests).toHaveLength(2);
    await reply(1, { data: [{ week: "2026-09-21", registrations: 42 }] });
    expect(state.weeklyData).toEqual([
        { week: "2026-09-21", registrations: 42 },
    ]);
    expect(state.weeklyData[0].revenue).toBeUndefined();
    expect(state.missing).toEqual([]);
    await reply(2, {}, 503);
    expect(state.missing).toEqual(["Daily signups (D1 snapshot)"]);
    expect(state.weeklyData[0].registrations).toBe(42);

    // The pending old revenue request must not populate the newly selected range.
    await act(async () => renderer.update(createElement(Probe, { weeks: 12 })));
    expect(state.weeklyData).toEqual([]);
    expect(state.missing).toEqual([]);
    await reply(3, { data: [{ week: "2026-09-21", revenue: 999 }] });
    expect(state.weeklyData).toEqual([]);
    expect(state.done).toEqual([]);
    expect(requests).toHaveLength(5);

    for (let i = 0; i < SOURCE_LABELS.length; i++) {
        const body = i === 0 ? { stars: 456 } : { data: [] };
        if (SOURCE_LABELS[i] === "Official apps") {
            body.data = [
                {
                    week: "2026-09-21",
                    officialApp_all: 7,
                    officialApp_cli: 7,
                    officialApp_play: 0,
                },
            ];
        }
        const failed = ["Retention", "Health stats", "Usage stats"].includes(
            SOURCE_LABELS[i],
        );
        if (SOURCE_LABELS[i] === "Usage stats")
            body.data = [{ week: "2026-09-21", total_tokens: 123 }];
        await reply(4 + i, body, failed ? 503 : 200);
    }
    expect(state.missing).toContain("Retention");
    expect(state.missing).toContain("Health stats");
    expect(state.missing).toContain("Tinybird (usage)");
    expect(state.weeklyData[0].tokens).toBeUndefined();
    expect(state.missing).not.toContain("User segments");
    expect(state.loading).toBe(false);
    expect(state.done).toEqual(SOURCE_LABELS);
    expect(state.github.stars).toBe(456);
    expect(state.weeklyData[0]).toMatchObject({
        officialApp_all: 7,
        officialApp_cli: 7,
        officialApp_play: 0,
    });
    expect(requests).toHaveLength(4 + SOURCE_LABELS.length);
});
