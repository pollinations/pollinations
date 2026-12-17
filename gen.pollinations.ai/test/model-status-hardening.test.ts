// Regression tests for the model-status audit finding: the /models/status
// route's own Tinybird fetch and fetchModelStats (the /models/stats leg) had
// no request deadline, so a slow or blackholed pipe pinned an unthrottled,
// unauthenticated Worker request, and the status route buffered the pipe's
// response whole. Both fetches now carry the same 5s deadline and manual
// redirects as fetchHealthRows, and the status read is bounded.
import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

const TINYBIRD_HOST = "api.europe-west2.gcp.tinybird.co";
const STATUS_PIPE = "/v0/pipes/model_route_health.json";
const STATS_PIPE = "/v0/pipes/public_model_stats.json";

async function fetchWorker(path: string) {
    const { default: worker } = await import("../src/index.ts");
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`),
        { ...env, ENVIRONMENT: "test" } as CloudflareBindings,
        context,
    );
    await waitOnExecutionContext(context);
    return response;
}

// The public-tinybird-pipes setup file answers these pipes generically, but
// these tests must observe the exact init the routes send, so intercept
// Tinybird calls here and delegate everything else (error ingest and any
// non-pipe traffic) to the pre-existing fetch, like mockCatalogHealth in
// models-retrieve.test.ts.
function interceptTinybird(
    respond: (
        url: URL,
        init: RequestInit | undefined,
    ) => Response | Promise<Response> | undefined,
): { url: URL; init: RequestInit | undefined }[] {
    const calls: { url: URL; init: RequestInit | undefined }[] = [];
    const networkFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(
            input instanceof Request ? input.url : String(input),
        );
        if (url.hostname === TINYBIRD_HOST) {
            calls.push({ url, init });
            const response = respond(url, init);
            if (response !== undefined) return response;
        }
        return networkFetch(input, init);
    });
    return calls;
}

// The piped calls must still see the deadline value the routes request, so
// record it while returning a real signal for the (instant) mocked responses.
function recordTimeouts(): number[] {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        timeouts.push(ms);
        return realTimeout(ms);
    });
    return timeouts;
}

// AbortSignal.timeout uses a native Workerd timer that vitest fake timers
// cannot advance, so fast-forward the deadline itself: every
// AbortSignal.timeout() aborts after 25ms while the mocked fetch stays
// pending until its signal fires, like a real blackholed fetch would.
function fastForwardDeadline() {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
        const deadline = new AbortController();
        setTimeout(
            () =>
                deadline.abort(
                    new DOMException(
                        "The operation timed out.",
                        "TimeoutError",
                    ),
                ),
            25,
        );
        return deadline.signal;
    });
}

// A fetch that never settles on its own; only a fetch honoring its request
// deadline can reject this, which is the behavior under test.
function hangOnAbort(init: RequestInit | undefined): Promise<Response> {
    return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
            reject(init?.signal?.reason),
        );
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("/models/status upstream hardening", () => {
    it("sends the Tinybird pipe a 5s deadline, manual redirects, and the shared edge cache", async () => {
        const timeouts = recordTimeouts();
        const calls = interceptTinybird((url) =>
            url.pathname === STATUS_PIPE
                ? Response.json({
                      data: [
                          {
                              model: "public-model",
                              model_used: "public-model",
                              status_2xx: 10,
                          },
                          {
                              model: "community/owner/private",
                              model_used: "community/owner/private",
                          },
                      ],
                      meta: [],
                  })
                : undefined,
        );

        const response = await fetchWorker("/models/status?minutes=60");

        expect(response.status).toBe(200);
        const body = (await response.json()) as { data: { model?: string }[] };
        expect(body.data).toHaveLength(1);
        expect(body.data[0]?.model).toBe("public-model");

        const pipeCalls = calls.filter(
            ({ url }) => url.pathname === STATUS_PIPE,
        );
        expect(pipeCalls).toHaveLength(1);
        const init = pipeCalls[0]?.init;
        expect(init?.redirect).toBe("manual");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(timeouts).toContain(5_000);
        // The edge cache that keeps one query per minute per colo stays put.
        expect(init?.cf).toMatchObject({ cacheTtl: 60, cacheEverything: true });
    });

    it("fails closed instead of pinning the Worker when the pipe never answers", async () => {
        fastForwardDeadline();
        interceptTinybird((url, init) =>
            url.pathname === STATUS_PIPE ? hangOnAbort(init) : undefined,
        );

        const response = await fetchWorker("/models/status");

        // The handler has no graceful degradation for a dead pipe, so the
        // deadline surfaces as the generic 500 instead of a hang.
        expect(response.status).toBe(500);
        expect(response.headers.get("cache-control")).toBeNull();
    });

    it("refuses to buffer a pipe response larger than the byte cap", async () => {
        // No Content-Length and an endless 1 MiB-chunk stream, so the bound
        // must trip while reading instead of via the header, and the read
        // must stop early instead of buffering the whole body.
        const chunk = new Uint8Array(1024 * 1024);
        let pulls = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulls += 1;
                controller.enqueue(chunk);
            },
        });
        interceptTinybird((url) =>
            url.pathname === STATUS_PIPE ? new Response(stream) : undefined,
        );

        const response = await fetchWorker("/models/status");

        expect(response.status).toBe(502);
        const error = (await response.json()) as { error?: { code?: string } };
        expect(error.error?.code).toBe("BAD_GATEWAY");
        expect(pulls).toBeLessThanOrEqual(4);
    });
});

describe("/models/stats upstream hardening", () => {
    it("sends the Tinybird stats pipe a 5s deadline and manual redirects", async () => {
        const timeouts = recordTimeouts();
        const calls = interceptTinybird((url) =>
            url.pathname === STATS_PIPE
                ? Response.json({
                      data: [
                          {
                              model: "public-model",
                              avg_cost_usd: 0,
                              request_count: 3,
                              user_count: 2,
                          },
                      ],
                  })
                : undefined,
        );

        const response = await fetchWorker("/models/stats");

        expect(response.status).toBe(200);
        const body = (await response.json()) as { data: { model: string }[] };
        expect(body.data).toHaveLength(1);

        const pipeCalls = calls.filter(
            ({ url }) => url.pathname === STATS_PIPE,
        );
        expect(pipeCalls).toHaveLength(1);
        expect(pipeCalls[0]?.init?.redirect).toBe("manual");
        expect(pipeCalls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
        expect(timeouts).toContain(5_000);
    });

    it("serves the documented empty feed instead of pinning the Worker when the stats pipe never answers", async () => {
        fastForwardDeadline();
        interceptTinybird((url, init) =>
            url.pathname === STATS_PIPE ? hangOnAbort(init) : undefined,
        );

        const response = await fetchWorker("/models/stats");

        // getModelStats swallows upstream failures (they stay outside the KV
        // cache so the next request retries) and serves the empty feed.
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ data: [] });
    });
});
