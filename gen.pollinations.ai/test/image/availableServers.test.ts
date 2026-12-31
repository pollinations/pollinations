import { gpuBackupKey } from "@shared/gpu-registry.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    __resetLatencyStateForTests,
    chooseWeightedServer,
    fetchFromWeightedServer,
    getRegisteredServers,
    recordLatency,
    registerServer,
    setServerRegistryBinding,
} from "../../src/image/availableServers.ts";
import { checkGpuBackups } from "../../src/image/gpuBackup.ts";

// Minimal in-memory KV stub matching the subset of KVNamespace we use.
function makeKv() {
    const store = new Map<string, string>();
    return {
        store,
        async get(key: string, _type?: "json") {
            const raw = store.get(key);
            if (raw === undefined) return null;
            return JSON.parse(raw);
        },
        async put(key: string, value: string) {
            store.set(key, value);
        },
        async list({ prefix }: { prefix: string }) {
            const keys = [...store.keys()]
                .filter((k) => k.startsWith(prefix))
                .map((name) => ({ name }));
            return { keys };
        },
        async delete(key: string) {
            store.delete(key);
        },
    } as unknown as KVNamespace;
}

describe("chooseWeightedServer", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("returns the only server when there is one", () => {
        const url = chooseWeightedServer([
            { url: "https://a", lastHeartbeat: 0 },
        ]);
        expect(url).toBe("https://a");
    });

    it("favours the faster (lower lastMs) server", () => {
        // Fast lastMs=1000 (weight 1.0), slow lastMs=5000 (weight 0.2).
        const servers = [
            { url: "https://fast", lastHeartbeat: 0, lastMs: 1000 },
            { url: "https://slow", lastHeartbeat: 0, lastMs: 5000 },
        ];
        const picks = { fast: 0, slow: 0 };
        // Deterministic sweep across [0,1) instead of real randomness.
        let i = 0;
        vi.spyOn(Math, "random").mockImplementation(() => {
            const v = i / 100;
            i = (i + 1) % 100;
            return v;
        });
        for (let n = 0; n < 100; n++) {
            if (chooseWeightedServer(servers) === "https://fast") picks.fast++;
            else picks.slow++;
        }
        // weight ratio 1.0 : 0.2 => fast should get ~5x the slow server's share.
        expect(picks.fast).toBeGreaterThan(picks.slow * 3);
    });

    it("gives unmeasured servers a neutral (non-zero) share so they get sampled", () => {
        const servers = [
            { url: "https://measured", lastHeartbeat: 0, lastMs: 1000 },
            { url: "https://new", lastHeartbeat: 0 },
        ];
        let i = 0;
        vi.spyOn(Math, "random").mockImplementation(() => {
            const v = i / 100;
            i = (i + 1) % 100;
            return v;
        });
        const seen = new Set<string>();
        for (let n = 0; n < 100; n++) seen.add(chooseWeightedServer(servers));
        // The new, unmeasured server must still be reachable (not starved).
        expect(seen.has("https://new")).toBe(true);
    });
});

describe("fetchFromWeightedServer", () => {
    beforeEach(() => {
        setServerRegistryBinding(makeKv(), "test");
        __resetLatencyStateForTests();
        vi.spyOn(Math, "random").mockReturnValue(0);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("retries a distinct worker when the selected worker returns 503", async () => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        const errorLog = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
        const warnLog = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = input.toString();
            calls.push(url);
            return url.startsWith("https://w1/")
                ? new Response("queue full", { status: 503 })
                : new Response("image", { status: 200 });
        });

        const response = await fetchFromWeightedServer("flux", {
            method: "POST",
            body: "request-body",
        });

        expect(response.response.status).toBe(200);
        expect(calls).toEqual(["https://w1/generate", "https://w2/generate"]);
        expect(errorLog).not.toHaveBeenCalled();
        expect(warnLog).toHaveBeenCalledOnce();
    });

    it.each([
        "error code: 1033\n",
        "Error 1016 earlier, error code: 1033",
        '<h1><span data-translate="error">Error</span> <span>1033</span></h1>',
    ])("retries a disconnected Cloudflare tunnel: %s", async (body) => {
        await registerServer("https://w1", "sana");
        await registerServer("https://w2", "sana");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(body, { status: 530 }))
            .mockResolvedValueOnce(new Response("image", { status: 200 }));
        const options = { method: "POST", body: "request-body" };

        const response = await fetchFromWeightedServer("sana", options);

        expect(response.response.status).toBe(200);
        expect(fetchMock.mock.calls).toEqual([
            ["https://w1/generate", options],
            ["https://w2/generate", options],
        ]);
    });

    it.each([
        [530, "error code: 1034"],
        [530, "error code: 10330"],
        [530, "Generation failed for seed 1033"],
        [502, "error code: 1033"],
    ])(
        "does not retry an unconfirmed tunnel failure: %s %s",
        async (status, body) => {
            await registerServer("https://w1", "sana");
            await registerServer("https://w2", "sana");
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const fetchMock = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValue(new Response(body, { status }));

            await expect(
                fetchFromWeightedServer("sana", { method: "POST" }),
            ).rejects.toMatchObject({ status, responseBody: body });
            expect(fetchMock).toHaveBeenCalledTimes(1);
        },
    );

    it("identifies each 530 route without logging the body or URL parameters", async () => {
        await registerServer("https://w1?private-marker", "sana");
        await registerServer("https://w2", "sana");
        const warn = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        const fail = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                new Response("Error 1033 private-marker", { status: 530 }),
            )
            .mockResolvedValueOnce(
                new Response("error code: 1016 private-marker", {
                    status: 530,
                }),
            );
        await expect(
            fetchFromWeightedServer("sana", { method: "POST" }),
        ).rejects.toMatchObject({ status: 530 });
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("host=w1 cloudflare=1033"),
        );
        expect(fail).toHaveBeenCalledWith(
            expect.stringContaining("host=w2 cloudflare=1016"),
        );
        expect(
            JSON.stringify([warn.mock.calls, fail.mock.calls]),
        ).not.toContain("private-marker");
    });

    it("tries each disconnected tunnel once and preserves the last error", async () => {
        await registerServer("https://w1", "sana");
        await registerServer("https://w2", "sana");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
                new Response("error code: 1033", { status: 530 }),
            );

        await expect(
            fetchFromWeightedServer("sana", { method: "POST" }),
        ).rejects.toMatchObject({
            status: 530,
            requestUrl: new URL("https://w2/generate"),
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("tries every worker once before returning a terminal 503", async () => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        const errorLog = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
        const warnLog = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            calls.push(input.toString());
            return new Response("queue full: private-marker", {
                status: 503,
                statusText: "private-marker",
            });
        });

        await expect(
            fetchFromWeightedServer("flux", { method: "POST" }),
        ).rejects.toMatchObject({
            status: 503,
            responseBody: "queue full: private-marker",
            requestUrl: new URL("https://w2/generate"),
        });
        expect(calls).toEqual(["https://w1/generate", "https://w2/generate"]);
        expect(errorLog).toHaveBeenCalledOnce();
        expect(warnLog).toHaveBeenCalledOnce();
        for (const log of [warnLog, errorLog]) {
            expect(JSON.stringify(log.mock.calls)).not.toContain(
                "private-marker",
            );
        }
    });

    it.each([
        new TypeError("fetch failed: connection refused"),
        new Error("Network connection lost."),
    ])("retries a distinct worker after %s", async (failure) => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = input.toString();
            calls.push(url);
            if (url.startsWith("https://w1/")) {
                throw failure;
            }
            return new Response("image", { status: 200 });
        });

        const response = await fetchFromWeightedServer("flux", {
            method: "POST",
            body: "request-body",
        });

        expect(response.response.status).toBe(200);
        expect(calls).toEqual(["https://w1/generate", "https://w2/generate"]);
    });

    it("does not retry a fetch rejection caused by application code", async () => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new TypeError("Cannot read properties of null"));

        await expect(
            fetchFromWeightedServer("flux", { method: "POST" }),
        ).rejects.toThrow("Cannot read properties of null");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("retains the last backend after exhausting network retries", async () => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        const cause = new TypeError("fetch failed: connection refused");
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(cause);
        await expect(
            fetchFromWeightedServer("flux", { method: "POST" }),
        ).rejects.toMatchObject({
            status: 502,
            requestUrl: new URL("https://w2/generate"),
            cause,
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not retry failures other than queue-full 503", async () => {
        await registerServer("https://w1", "flux");
        await registerServer("https://w2", "flux");
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("CUDA error", { status: 500 }));

        await expect(
            fetchFromWeightedServer("flux", { method: "POST" }),
        ).rejects.toMatchObject({ status: 500 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("retries another moss worker when the first returns 503", async () => {
        await registerServer("https://moss1", "moss");
        await registerServer("https://moss2", "moss");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = input.toString();
            calls.push(url);
            return calls.length === 1
                ? new Response("queue full", { status: 503 })
                : new Response("image", { status: 200 });
        });

        const response = await fetchFromWeightedServer("moss", {
            method: "POST",
            body: "request-body",
        });

        expect(response.response.status).toBe(200);
        expect(calls).toHaveLength(2);
        expect(new Set(calls)).toEqual(
            new Set(["https://moss1/generate", "https://moss2/generate"]),
        );
    });
});

describe("scheduled GPU backup health", () => {
    afterEach(() => vi.restoreAllMocks());

    it("checks configured hosts without registrations, confirms distinct failures and clears on success or removal", async () => {
        const kv = makeKv();
        const bindings = {
            KV: kv,
            ENVIRONMENT: "test" as const,
            PLN_GPU_TOKEN: "first, second",
        };
        const configured = {
            ...bindings,
            GPU_BACKUP_ROUTES: {
                "https://tunnel.test": "https://backup.test",
                klein: "https://private.test",
            },
        };
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValueOnce(new Error("timeout"))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: { location: "https://other.test" },
                }),
            )
            .mockImplementation(
                async () => new Response(null, { status: 204 }),
            );
        const snapshot = () => kv.get(gpuBackupKey("test"), "json");
        await checkGpuBackups(bindings, 0);
        expect(request).not.toHaveBeenCalled();
        await checkGpuBackups(configured, 300000);
        await checkGpuBackups(configured, 300000);
        expect(request).toHaveBeenCalledTimes(2);
        for (const host of ["backup.test", "private.test"]) {
            expect(request).toHaveBeenCalledWith(
                `https://${host}/generate/health`,
                expect.objectContaining({
                    method: "POST",
                    redirect: "manual",
                    headers: { "x-backend-token": "first" },
                }),
            );
        }
        expect(await snapshot()).toMatchObject({
            routes: {
                "backup.test": { status: 0, confirmed: false },
                "private.test": { status: 204, confirmed: false },
            },
        });
        await checkGpuBackups(configured, 600000);
        expect(await snapshot()).toMatchObject({
            routes: { "backup.test": { status: 302, confirmed: true } },
        });
        await checkGpuBackups(configured, 900000);
        expect(await snapshot()).toMatchObject({
            routes: { "backup.test": { status: 204, confirmed: false } },
        });
        await checkGpuBackups(bindings, 1200000);
        expect(await snapshot()).toEqual({ at: 1200000, routes: {} });
        expect(request).toHaveBeenCalledTimes(6);
    });

    it("never sends credentials to malformed routes or targets supplied by KV", async () => {
        const kv = makeKv();
        await kv.put(
            gpuBackupKey("test"),
            JSON.stringify({
                at: 1,
                routes: { "other.test": { status: 500 } },
            }),
        );
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("unexpected request"));
        await checkGpuBackups(
            {
                KV: kv,
                ENVIRONMENT: "test",
                PLN_GPU_TOKEN: "test-only",
                GPU_BACKUP_ROUTES: {
                    "https://primary.test": "https://primary.test",
                    "http://insecure.test": "https://backup.test",
                    klein: "https://test:8443",
                },
            },
            300000,
        );
        expect(request).not.toHaveBeenCalled();
        expect(await kv.get(gpuBackupKey("test"), "json")).toMatchObject({
            routes: { "invalid-configuration": { status: 0 } },
        });
    });
});

describe("GPU backup route", () => {
    const url = "https://tunnel.test";
    const directUrl = "https://backup.test";
    const options = { method: "POST", body: JSON.stringify({ seed: 42 }) };
    let kv: KVNamespace;

    beforeEach(async () => {
        kv = makeKv();
        setServerRegistryBinding(kv, "test", { [url]: directUrl });
        __resetLatencyStateForTests();
        await registerServer(url, "sana", { directUrl, tunnelHealthy: true });
    });
    afterEach(() => vi.restoreAllMocks());

    it.each(["sana", "flux", "moss", "zimage"] as const)(
        "%s switches immediately, keeps one GPU weight and honors the kill switch on stale KV",
        async (pool) => {
            const fetchMock = vi
                .spyOn(globalThis, "fetch")
                .mockImplementation(async () => new Response("image"));
            await registerServer(url, pool, {
                directUrl,
                tunnelHealthy: false,
            });
            expect(await getRegisteredServers(pool)).toHaveLength(1);
            const routeLog = vi
                .spyOn(console, "info")
                .mockImplementation(() => undefined);
            const selected = await fetchFromWeightedServer(pool, options);
            expect(selected.serverUrl).toBe(url);
            setServerRegistryBinding(kv, "test");
            await fetchFromWeightedServer(pool, options);
            setServerRegistryBinding(kv, "test", { [url]: directUrl });
            await registerServer(url, pool, { directUrl, tunnelHealthy: true });
            await fetchFromWeightedServer(pool, options);
            expect(routeLog).toHaveBeenCalledExactlyOnceWith(
                `[${pool}] GPU route`,
                {
                    gpu: "tunnel.test",
                    route: "direct",
                },
            );
            expect(fetchMock.mock.calls.map(([target]) => target)).toEqual([
                `${directUrl}/generate`,
                `${url}/generate`,
                `${url}/generate`,
            ]);
        },
    );

    it.each([
        "https://other.test",
        "https://backup.test/path",
        "http://backup.test",
    ])(
        "ignores an unapproved heartbeat destination %s",
        async (destination) => {
            __resetLatencyStateForTests();
            await registerServer(url, "sana", {
                directUrl: destination,
                tunnelHealthy: false,
            });
            const request = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValue(new Response("image"));
            await fetchFromWeightedServer("sana", options);
            expect(request).toHaveBeenCalledExactlyOnceWith(
                `${url}/generate`,
                options,
            );
        },
    );

    it.each([530, 502, "network"] as const)(
        "replays the same request just once on %s",
        async (failure) => {
            const request = vi.spyOn(globalThis, "fetch");
            if (failure === "network")
                request.mockRejectedValueOnce(
                    new Error("Network connection lost."),
                );
            else
                request.mockResolvedValueOnce(
                    new Response("edge error", {
                        status: failure,
                        headers:
                            failure === 502
                                ? { "cf-error-origin": "edge" }
                                : {},
                    }),
                );
            request.mockResolvedValueOnce(new Response("image"));
            const result = await fetchFromWeightedServer("sana", options);
            expect(await result.response.text()).toBe("image");
            const init = { ...options, redirect: "manual" };
            expect(request.mock.calls).toEqual([
                [`${url}/generate`, init],
                [`${directUrl}/generate`, init],
            ]);
        },
    );

    it("retries the plain 502 returned by a disconnected tunnel without diagnostic headers", async () => {
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                new Response("error code: 502\n", {
                    status: 502,
                    headers: {
                        "content-type": "text/plain; charset=UTF-8",
                        "cf-ray": "test",
                    },
                }),
            )
            .mockResolvedValueOnce(new Response("image"));
        const result = await fetchFromWeightedServer("sana", options);
        expect(result.routeUrl).toBe(directUrl);
        expect(await result.response.text()).toBe("image");
        expect(request).toHaveBeenCalledTimes(2);
    });

    it.each([302, 429, 503, 502, 500])(
        "does not switch routes for an origin %s",
        async (status) => {
            const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response("origin", {
                    status,
                    headers: { "cf-ray": "test" },
                }),
            );
            await expect(
                fetchFromWeightedServer("sana", options),
            ).rejects.toMatchObject({ upstreamStatus: status });
            expect(request).toHaveBeenCalledOnce();
        },
    );

    it("routes new requests while an earlier tunnel response is stalled", async () => {
        const stalled = Promise.withResolvers<Response>();
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockReturnValueOnce(stalled.promise)
            .mockResolvedValueOnce(new Response("backup"));
        const pending = fetchFromWeightedServer("sana", options);
        try {
            await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
            await registerServer(url, "sana", {
                directUrl,
                tunnelHealthy: false,
            });
            const next = await fetchFromWeightedServer("sana", options);
            expect(next.routeUrl).toBe(directUrl);
            expect(await next.response.text()).toBe("backup");
        } finally {
            stalled.resolve(new Response("original"));
        }
        expect(await (await pending).response.text()).toBe("original");
        expect(request).toHaveBeenCalledTimes(2);
    });

    it.each([503, "1033", "network"] as const)(
        "moves to the next GPU after a backup %s during an outage",
        async (failure) => {
            const sibling = "https://sibling.test";
            await registerServer(url, "sana", {
                directUrl,
                tunnelHealthy: false,
            });
            await registerServer(sibling, "sana");
            vi.spyOn(Math, "random").mockReturnValue(0);
            const request = vi.spyOn(globalThis, "fetch");
            if (failure === "network") {
                request.mockRejectedValueOnce(new TypeError("fetch failed"));
            } else {
                request.mockResolvedValueOnce(
                    failure === 503
                        ? new Response("Queue full", { status: 503 })
                        : new Response("error code: 1033", { status: 530 }),
                );
            }
            request.mockResolvedValueOnce(new Response("image"));
            const selected = await fetchFromWeightedServer("sana", options);
            expect(selected.serverUrl).toBe(sibling);
            expect(request.mock.calls).toEqual([
                [`${directUrl}/generate`, { ...options, redirect: "manual" }],
                [`${sibling}/generate`, options],
            ]);
        },
    );

    it("visits each GPU once and stops at the last backup", async () => {
        const sibling = "https://sibling.test";
        const siblingBackup = "https://sibling-backup.test";
        setServerRegistryBinding(kv, "test", {
            [url]: directUrl,
            [sibling]: siblingBackup,
        });
        await registerServer(sibling, "sana", {
            directUrl: siblingBackup,
            tunnelHealthy: true,
        });
        vi.spyOn(Math, "random").mockReturnValue(0);
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response("offline", { status: 530 }))
            .mockRejectedValueOnce(new TypeError("fetch failed"))
            .mockResolvedValueOnce(new Response("offline", { status: 530 }))
            .mockResolvedValueOnce(new Response("Queue full", { status: 503 }));
        await expect(
            fetchFromWeightedServer("sana", options),
        ).rejects.toMatchObject({
            upstreamStatus: 503,
            requestUrl: new URL(`${siblingBackup}/generate`),
        });
        expect(request.mock.calls.map(([target]) => target)).toEqual(
            [url, directUrl, sibling, siblingBackup].map(
                (origin) => `${origin}/generate`,
            ),
        );
    });

    it("does not leave the GPU for a backup 429", async () => {
        await registerServer("https://sibling.test", "sana");
        vi.spyOn(Math, "random").mockReturnValue(0);
        const request = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response("offline", { status: 530 }))
            .mockResolvedValueOnce(new Response("limit", { status: 429 }));
        await expect(
            fetchFromWeightedServer("sana", options),
        ).rejects.toMatchObject({
            upstreamStatus: 429,
            requestUrl: new URL(`${directUrl}/generate`),
        });
        expect(request).toHaveBeenCalledTimes(2);
    });
});

describe("getRegisteredServers", () => {
    afterEach(() => vi.restoreAllMocks());

    it("uses the production pool and excludes heartbeats at the 180-second cutoff", async () => {
        const kv = makeKv();
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now);
        setServerRegistryBinding(kv, "production");
        for (const [environment, pool, id, age] of [
            ["production", "sana", "live", 179_999],
            ["production", "sana", "expired", 180_000],
            ["staging", "sana", "staging", 0],
            ["production", "flux", "flux", 0],
        ] as const) {
            await kv.put(
                `image:server:${environment}:${pool}:${id}`,
                JSON.stringify({
                    url: `https://${id}`,
                    lastHeartbeat: now - age,
                }),
            );
        }
        await kv.put("image:latency:production:sana:live", "2500");
        expect(await getRegisteredServers("sana")).toEqual([
            { url: "https://live", lastHeartbeat: now - 179_999, lastMs: 2500 },
        ]);
    });
});

describe("recordLatency", () => {
    beforeEach(() => {
        setServerRegistryBinding(makeKv(), "test");
        __resetLatencyStateForTests();
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("stores the last latency on the server entry", async () => {
        await registerServer("https://w1", "zimage");
        await recordLatency("zimage", "https://w1", 2000);
        const w1 = (await getRegisteredServers("zimage")).find(
            (s) => s.url === "https://w1",
        );
        expect(w1?.lastMs).toBe(2000);
    });

    it("throttles repeated writes (keeps the first, ignores the immediate second)", async () => {
        await registerServer("https://w1", "zimage");
        await recordLatency("zimage", "https://w1", 2000);
        await recordLatency("zimage", "https://w1", 9000); // within throttle window
        const w1 = (await getRegisteredServers("zimage")).find(
            (s) => s.url === "https://w1",
        );
        expect(w1?.lastMs).toBe(2000);
    });

    it("does not surface a server that only has a latency key (no heartbeat)", async () => {
        await recordLatency("zimage", "https://ghost", 1234);
        const servers = await getRegisteredServers("zimage");
        expect(servers).toHaveLength(0);
    });

    it("keeps lastMs when a later heartbeat re-registers the server", async () => {
        // The bug this fix addresses: a heartbeat must never wipe the routing
        // weight. Latency and heartbeat live under separate keys, so a fresh
        // registerServer cannot drop lastMs.
        await registerServer("https://w1", "zimage");
        await recordLatency("zimage", "https://w1", 2000);
        // Simulate the next heartbeat (past the 30s heartbeat throttle).
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
        await registerServer("https://w1", "zimage");
        const w1 = (await getRegisteredServers("zimage")).find(
            (s) => s.url === "https://w1",
        );
        expect(w1?.lastMs).toBe(2000);
    });

    it("ignores invalid latency values (0, negative, NaN)", async () => {
        await registerServer("https://w1", "zimage");
        for (const bad of [0, -5, Number.NaN]) {
            await recordLatency("zimage", "https://w1", bad);
        }
        const w1 = (await getRegisteredServers("zimage")).find(
            (s) => s.url === "https://w1",
        );
        expect(w1?.lastMs).toBeUndefined();
    });

    it("records a new latency once the throttle window has passed", async () => {
        await registerServer("https://w1", "zimage");
        await recordLatency("zimage", "https://w1", 2000);
        // Advance time past the 20s throttle window.
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 21_000);
        await recordLatency("zimage", "https://w1", 3500);
        const w1 = (await getRegisteredServers("zimage")).find(
            (s) => s.url === "https://w1",
        );
        expect(w1?.lastMs).toBe(3500);
    });
});
