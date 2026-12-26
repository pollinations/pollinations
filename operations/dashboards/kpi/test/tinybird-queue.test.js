import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { kpiRoutes } from "../worker/kpi.ts";
import { tinybirdEnv } from "./tinybird-env.js";

const request = (env, path) => kpiRoutes.request(path, {}, env);
const miss = () => ({ match: async () => undefined, put: async () => {} });

beforeEach(() => {
    vi.stubGlobal("caches", { open: async () => miss() });
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("serializes two cold loads across pipes and shares identical weeks before KV catches up", async () => {
    vi.useFakeTimers({
        toFake: ["Date"],
        now: new Date("2026-10-13T00:00:00Z"),
    });
    const weeks = { get: async () => null, put: vi.fn() };
    const env = tinybirdEnv(weeks);
    let active = 0;
    let peak = 0;
    const upstream = vi.fn(async (url) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return Response.json({ data: [{ url }] });
    });
    vi.stubGlobal("fetch", upstream);

    const load = async (pipe) =>
        (await request(env, `/${pipe}?weeks_back=1`)).json();
    const [health, usage, repeated] = await Promise.all([
        load("health"),
        load("usage"),
        load("health"),
    ]);
    expect(peak).toBe(1);
    expect(upstream).toHaveBeenCalledTimes(4);
    expect(weeks.put).toHaveBeenCalledTimes(2);
    expect(health.data).toHaveLength(2);
    expect(health).toEqual(repeated);
    expect(usage.data[0].url).toContain("weekly_usage_stats");
    vi.advanceTimersByTime(60000);
    await load("health");
    expect(upstream).toHaveBeenCalledTimes(6);
});

it("serves edge and KV hits without the queue and never fetches directly on queue failure", async () => {
    vi.useFakeTimers({
        toFake: ["Date"],
        now: new Date("2026-10-13T00:00:00Z"),
    });
    const edge = miss();
    edge.match = async (key) =>
        key.url.includes("2026-10-12")
            ? Response.json({ data: [{ week: "current" }] })
            : undefined;
    vi.stubGlobal("caches", { open: async () => edge });
    const env = tinybirdEnv({
        get: async () => ({
            data: [{ week: "finished" }],
            expiresAt: Date.now() / 1000 + 120,
        }),
    });
    env.KPI_TINYBIRD_QUEUE.getByName = vi.fn(() => {
        throw new Error("offline");
    });
    vi.stubGlobal("fetch", vi.fn());
    const hit = await request(env, "/usage?weeks_back=1");
    expect(await hit.json()).toEqual({
        data: [{ week: "finished" }, { week: "current" }],
    });
    expect(env.KPI_TINYBIRD_QUEUE.getByName).not.toHaveBeenCalled();

    const failure = await request(env, "/retention");
    expect(failure.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
});

it("releases the queue after an upstream failure and never reuses the failure", async () => {
    const env = tinybirdEnv();
    const upstream = vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 404 }))
        .mockResolvedValueOnce(Response.json({ data: [{ week: "ok" }] }));
    vi.stubGlobal("fetch", upstream);
    const load = () => request(env, "/official-apps?weeks_back=0");
    const [failed, next] = await Promise.all([load(), load()]);
    expect(failed.status).toBe(503);
    expect(await next.json()).toEqual({ data: [{ week: "ok" }] });
});

it("aborts a stuck fetch after 15 seconds and gives the next request its own deadline", async () => {
    vi.useFakeTimers();
    const env = tinybirdEnv();
    const upstream = vi
        .fn()
        .mockImplementationOnce(
            (_, { signal }) =>
                new Promise((_, reject) => {
                    signal.addEventListener("abort", () =>
                        reject(signal.reason),
                    );
                }),
        )
        .mockImplementationOnce((_, { signal }) => {
            signal.throwIfAborted();
            return Response.json({ data: [{ week: "ok" }] });
        });
    vi.stubGlobal("fetch", upstream);
    const loads = Promise.all([
        request(env, "/usage?weeks_back=0"),
        request(env, "/retention"),
    ]);
    await vi.advanceTimersByTimeAsync(14999);
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const [failed, next] = await loads;
    expect(failed.status).toBe(503);
    expect(await next.json()).toEqual({ data: [{ week: "ok" }] });
    expect(upstream).toHaveBeenCalledTimes(2);
});

it("lets another query through during a rate-limit retry delay", async () => {
    vi.useFakeTimers();
    const env = tinybirdEnv();
    const upstream = vi
        .fn(async () => Response.json({ data: [] }))
        .mockResolvedValueOnce(new Response("", { status: 429 }));
    vi.stubGlobal("fetch", upstream);
    const retry = request(env, "/retention");
    await vi.advanceTimersByTimeAsync(0);
    expect((await request(env, "/activations")).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await retry).status).toBe(200);
    expect(upstream.mock.calls[2][0]).toBe(upstream.mock.calls[0][0]);
});
