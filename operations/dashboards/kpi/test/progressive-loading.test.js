import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { SOURCE_LABELS, useKpiData } from "../src/hooks/useKpiData";

let renderer;
afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    vi.unstubAllGlobals();
});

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
