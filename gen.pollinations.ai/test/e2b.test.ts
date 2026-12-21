import {
    createExecutionContext,
    createScheduledController,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import { heldFromKey } from "@shared/billing/wallet-holds.ts";
import { apikey, user } from "@shared/db/better-auth.ts";
import { sandboxKeep, sandboxPort } from "@shared/db/sandbox.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, vi } from "vitest";
import worker from "../src/index.ts";
import { sandboxPortHost, servePort } from "../src/routes/e2b.ts";

const E2B = "https://api.e2b.app";
// The fake's 2 vCPU, 512 MiB sandbox for 300 s, at E2B's list rates.
const COST_300S = 300 * (2 * 0.000014 + 0.5 * 0.0000045);
// During the launch promo, callers pay 25% of the list price.
const LEASE_300S = COST_300S * 0.25;

type Sandbox = {
    sandboxID: string;
    startedAt: string;
    endAt: string;
    cpuCount: number;
    memoryMB: number;
    state: "running" | "paused";
    metadata: Record<string, string>;
    envVars?: Record<string, string>;
    secure?: boolean;
    autoPause?: boolean;
    autoResume?: unknown;
    lifecycle?: { onTimeout: string; autoResume: boolean };
    // What the fake's metrics report.
    cpuUsedPct?: number;
};

type PortRequest = {
    host: string;
    method: string;
    path: string;
    trafficToken: string | null;
    body: string;
    sandboxID?: string | null;
};

type WrittenFile = {
    sandboxID: string;
    path: string | null;
    username: string | null;
    accessToken: string | null;
    content: string;
};

const inSeconds = (seconds: number) =>
    new Date(Date.now() + seconds * 1000).toISOString();

// E2B ends a run 24 hours after it started.
const RUN_MS = 86_400_000;

// Sandbox IDs stay unique across the file, as E2B's are: gen caches what it
// learns about an ID for good.
let created = 0;

// A tiny in-memory E2B control API that also records Tinybird events and
// files written into sandboxes. Everything else goes to the real fetch, which
// the test environment needs.
function stubE2b() {
    const sandboxes: Sandbox[] = [];
    const events: Record<string, unknown>[] = [];
    const files: WrittenFile[] = [];
    const portRequests: PortRequest[] = [];
    // Gen reaching a paused sandbox's port sometimes gets Cloudflare's own
    // HTML 502 page, not E2B's JSON (seen on staging, 14 Dec 2026).
    const edge = { htmlFor502: false };
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === new URL(env.TINYBIRD_INGEST_URL).origin) {
            events.push(JSON.parse(await request.text()));
            return new Response(null, { status: 202 });
        }
        // E2B's SDKs name the envd host and put the sandbox in a header.
        if (url.hostname === "sandbox.e2b.app") {
            return new Response("envd says hi", {
                headers: { "x-app": "envd" },
            });
        }
        const envd = url.hostname.match(/^49983-(\w+)\.e2b\.app$/);
        if (envd && url.pathname === "/files") {
            const file = (await request.formData()).get("file") as File;
            files.push({
                sandboxID: envd[1],
                path: url.searchParams.get("path"),
                username: url.searchParams.get("username"),
                accessToken: request.headers.get("x-access-token"),
                content: await file.text(),
            });
            return Response.json([{ type: "file" }]);
        }
        // E2B's proxy in front of each sandbox port answers only while the
        // sandbox runs; the fake's server echoes what reached it.
        const port = url.hostname.match(/^(\d+)-(\w+)\.e2b\.app$/);
        if (port) {
            const sandbox = sandboxes.find((s) => s.sandboxID === port[2]);
            if (sandbox?.state !== "running") {
                if (edge.htmlFor502) {
                    return new Response("<!DOCTYPE html><title>502</title>", {
                        status: 502,
                        headers: { "content-type": "text/html" },
                    });
                }
                return Response.json(
                    {
                        sandboxId: port[2],
                        message: "The sandbox was not found",
                        code: 502,
                    },
                    { status: 502 },
                );
            }
            portRequests.push({
                host: url.host,
                method: request.method,
                path: url.pathname + url.search,
                trafficToken: request.headers.get("e2b-traffic-access-token"),
                body: await request.text(),
                ...(request.headers.has("e2b-sandbox-id") && {
                    sandboxID: request.headers.get("e2b-sandbox-id"),
                }),
            });
            // Like polli's websocat in front of sshd, but an echo.
            if (request.headers.get("upgrade") === "websocket") {
                const [client, server] = Object.values(new WebSocketPair());
                server.accept();
                server.addEventListener("message", (event) =>
                    server.send(`echo ${event.data}`),
                );
                return new Response(null, { status: 101, webSocket: client });
            }
            return new Response(`port ${port[1]} says hi`, {
                headers: { "x-app": "echo" },
            });
        }
        if (url.origin !== E2B) return realFetch(input, init);
        // The team key replaces the caller's key.
        expect(request.headers.get("x-api-key")).toBe(
            "not-a-secret-workers-test-only",
        );
        expect(request.headers.get("authorization")).toBeNull();
        const body = (await request.json().catch(() => ({}))) as {
            templateID?: string;
            timeout?: number;
            metadata?: Record<string, string>;
            envVars?: Record<string, string>;
            secure?: boolean;
            autoPause?: boolean;
            autoResume?: unknown;
        };

        if (
            /^(\/v2)?\/sandboxes$/.test(url.pathname) &&
            request.method === "POST"
        ) {
            if (body.templateID === "missing") {
                return Response.json(
                    { code: 400, message: "Template not found" },
                    { status: 400 },
                );
            }
            // One clock reading, so the lease is exactly `timeout` long.
            const now = Date.now();
            const sandbox: Sandbox = {
                sandboxID: `sbx${++created}`,
                startedAt: new Date(now).toISOString(),
                endAt: new Date(
                    now + (body.timeout ?? 300) * 1000,
                ).toISOString(),
                cpuCount: 2,
                memoryMB: 512,
                state: "running",
                metadata: body.metadata ?? {},
                envVars: body.envVars,
                secure: body.secure,
                autoPause: body.autoPause,
                autoResume: body.autoResume,
                lifecycle: {
                    onTimeout: body.autoPause ? "pause" : "kill",
                    autoResume: false,
                },
            };
            sandboxes.push(sandbox);
            return Response.json(
                { sandboxID: sandbox.sandboxID, envdAccessToken: "envd" },
                { status: 201 },
            );
        }
        if (url.pathname === "/v2/sandboxes" && request.method === "GET") {
            const filter = new URLSearchParams(
                url.searchParams.get("metadata") ?? "",
            );
            const state = url.searchParams.get("state");
            return Response.json(
                sandboxes.filter(
                    (s) =>
                        [...filter].every(([k, v]) => s.metadata[k] === v) &&
                        (!state || s.state === state),
                ),
            );
        }

        const [, id, action = ""] =
            url.pathname.match(/^(?:\/v2)?\/sandboxes\/([^/]+)(\/.+)?$/) ?? [];
        const sandbox = sandboxes.find((s) => s.sandboxID === id);
        if (!sandbox) {
            return Response.json(
                { code: 404, message: "not found" },
                { status: 404 },
            );
        }
        const call = `${request.method} ${action}`;
        if (call === "GET ") return Response.json(sandbox);
        if (call === "DELETE ") {
            sandboxes.splice(sandboxes.indexOf(sandbox), 1);
            return new Response(null, { status: 204 });
        }
        if (call === "POST /timeout") {
            // Like E2B, end the lease with the run at the latest, and refuse
            // to renew a paused sandbox or a run past its end (keep_alive.go).
            if (sandbox.state !== "running") {
                return Response.json(
                    { code: 404, message: "Sandbox not found" },
                    { status: 404 },
                );
            }
            const runEnd = Date.parse(sandbox.startedAt) + RUN_MS;
            if (Date.now() > runEnd) {
                return Response.json(
                    { code: 400, message: "Max instance length exceeded" },
                    { status: 400 },
                );
            }
            sandbox.endAt = new Date(
                Math.min(Date.now() + (body.timeout ?? 0) * 1000, runEnd),
            ).toISOString();
            return new Response(null, { status: 204 });
        }
        if (call === "GET /metrics") {
            const start = Number(url.searchParams.get("start"));
            expect(Date.now() / 1000 - start).toBeCloseTo(300, -1);
            return Response.json(
                sandbox.cpuUsedPct === undefined
                    ? []
                    : [
                          {
                              timestampUnix: start,
                              cpuUsedPct: sandbox.cpuUsedPct,
                          },
                      ],
            );
        }
        if (call === "GET /logs") {
            const start = url.searchParams.get("start");
            return Response.json({ logs: [{ line: `since ${start}` }] });
        }
        if (call === "POST /pause") {
            // Like E2B, a paused sandbox reports its pause time as endAt.
            sandbox.state = "paused";
            sandbox.endAt = inSeconds(0);
            return new Response(null, { status: 204 });
        }
        if (call === "POST /connect") {
            const endAt = inSeconds(body.timeout ?? 300);
            const resumed = sandbox.state === "paused";
            // Like E2B, resuming starts a new run (create_instance.go).
            if (resumed) sandbox.startedAt = inSeconds(0);
            sandbox.state = "running";
            sandbox.endAt =
                resumed || endAt > sandbox.endAt ? endAt : sandbox.endAt;
            return Response.json(
                { ...sandbox, trafficAccessToken: "traffic" },
                { status: resumed ? 201 : 200 },
            );
        }
        return new Response("unexpected", { status: 500 });
    });
    return {
        sandboxes,
        files,
        portRequests,
        edge,
        leases: () => events.filter((e) => e.eventType === "sandbox.lease"),
    };
}

// E2B's SDKs send the key in X-API-KEY.
const call = (key: string, path: string, init?: RequestInit) =>
    SELF.fetch(`https://gen.pollinations.ai/alpha/e2b${path}`, {
        ...init,
        headers: { "x-api-key": key, "content-type": "application/json" },
    });

const post = (key: string, path: string, body?: unknown) =>
    call(key, path, {
        method: "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
    });

const createSandbox = (key: string, body: Record<string, unknown> = {}) =>
    post(key, "/v2/sandboxes", { templateID: "base", ...body });

const sandboxKey = (tierBalance = 10, pollenBudget?: number) =>
    createTestApiKey({
        accountPermissions: ["machines"],
        pollenBudget,
        user: { tierBalance },
    });

const questPollen = async (userId: string) =>
    (await getUserBalance(drizzle(env.DB), userId)).tierBalance;

/** What the key can still spend: its budget less what running holds set aside. */
async function keyBudget(id: string) {
    const [key] = await drizzle(env.DB)
        .select({
            remaining: sql<
                number | null
            >`ROUND(${apikey.pollenBalance} - ${heldFromKey(id)}, 8)`,
        })
        .from(apikey)
        .where(eq(apikey.id, id));
    return key.remaining;
}

const keeps = () => drizzle(env.DB).select().from(sandboxKeep);

afterEach(() => {
    vi.unstubAllGlobals();
});

test("refuses oversized sandbox API bodies before any E2B call", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();

    const oversized = await createSandbox(owner.key, {
        metadata: { pad: "x".repeat(8 * 1024 * 1024) },
    });
    expect(oversized.status).toBe(413);

    // A streamed body without Content-Length is counted as it is read.
    const created = await createSandbox(owner.key);
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const pause = await call(owner.key, `/sandboxes/${sandboxID}/pause`, {
        method: "POST",
        body: new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]).stream(),
    });
    expect(pause.status).toBe(413);

    expect(e2b.sandboxes).toHaveLength(1);
    expect(e2b.sandboxes[0].state).toBe("running");

    // envd's proxy carries file uploads and is not capped.
    const upload = await SELF.fetch(
        "https://gen.pollinations.ai/alpha/e2b/sandbox/files",
        {
            method: "POST",
            headers: {
                "e2b-sandbox-id": sandboxID,
                "e2b-sandbox-port": "49983",
            },
            body: new Uint8Array(9 * 1024 * 1024),
        },
    );
    expect(upload.status).toBe(200);
});

test("create pays the lease up front and hides the sandbox from other users", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const other = await sandboxKey();

    // The owner and creator-key tags cannot be spoofed.
    const created = await createSandbox(owner.key, {
        metadata: {
            app: "demo",
            pollinations_user: other.userId,
            pollinations_api_key_id: other.id,
        },
    });
    expect(created.status).toBe(201);
    // E2B's SDKs then reach the sandbox through gen.
    const { sandboxID, domain } = await created.json<{
        sandboxID: string;
        domain: string;
    }>();
    expect(domain).toBe("pollinations.app");
    expect(e2b.sandboxes[0].metadata).toEqual({
        app: "demo",
        pollinations_user: owner.userId,
        pollinations_api_key_id: owner.id,
    });
    // envd in the sandbox needs its access token.
    expect(e2b.sandboxes[0].secure).toBe(true);
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - LEASE_300S, 8);
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(1));
    expect(e2b.leases()[0]).toMatchObject({
        userId: owner.userId,
        modelProviderUsed: "e2b",
        isBilledUsage: true,
    });
    expect(e2b.leases()[0].totalPrice).toBeCloseTo(LEASE_300S, 8);
    expect(e2b.leases()[0].totalCost).toBeCloseTo(COST_300S, 8);

    // Nor can the list filter or a sandbox ID reach another user's sandbox.
    const spoofed = new URLSearchParams({
        metadata: `pollinations_user=${owner.userId}`,
    });
    const listed = await call(other.key, `/v2/sandboxes?${spoofed}`);
    expect(await listed.json()).toEqual([]);
    const read = await call(other.key, `/sandboxes/${sandboxID}`);
    expect(read.status).toBe(404);
    expect(await read.json()).toEqual({
        code: 404,
        message: `Sandbox ${sandboxID} not found`,
    });
    const kill = await call(other.key, `/sandboxes/${sandboxID}`, {
        method: "DELETE",
    });
    expect(kill.status).toBe(404);
    const logs = `/sandboxes/${sandboxID}/logs?start=5`;
    expect((await call(other.key, logs)).status).toBe(404);
    expect(await (await call(owner.key, logs)).json()).toEqual({
        logs: [{ line: "since 5" }],
    });

    const own = await call(owner.key, "/v2/sandboxes");
    expect(await own.json()).toMatchObject([
        { sandboxID, domain: "pollinations.app" },
    ]);
    const killed = await call(owner.key, `/sandboxes/${sandboxID}`, {
        method: "DELETE",
    });
    expect(killed.status).toBe(204);
    expect(e2b.sandboxes).toEqual([]);
});

test("with wallet holds on, create sets the lease aside, charges it once and leaves nothing held", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const ctx = createExecutionContext();
    const created = await worker.fetch(
        new Request("https://gen.pollinations.ai/alpha/e2b/v2/sandboxes", {
            method: "POST",
            headers: {
                "x-api-key": owner.key,
                "content-type": "application/json",
            },
            body: JSON.stringify({ templateID: "base" }),
        }),
        { ...env },
        ctx,
    );
    const body = await created.text();
    await waitOnExecutionContext(ctx);
    expect(created.status, body).toBe(201);
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - LEASE_300S, 8);
    expect(e2b.leases()).toHaveLength(1);
    const held = await env.DB.prepare(
        "SELECT COUNT(*) AS holds FROM wallet_hold WHERE user_id = ?",
    )
        .bind(owner.userId)
        .first<{ holds: number }>();
    expect(held?.holds).toBe(0);
});

test("a lease that runs out pauses the sandbox unless the caller asks E2B to kill it", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();

    // E2B's SDKs omit autoPause unless told `lifecycle.onTimeout`.
    expect((await createSandbox(owner.key)).status).toBe(201);
    expect((await createSandbox(owner.key, { autoPause: false })).status).toBe(
        201,
    );
    expect(e2b.sandboxes.map((s) => s.autoPause)).toEqual([true, false]);
});

test("a running sandbox pays only past its lease; pausing gives up the rest", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const connect = (seconds: number) =>
        post(owner.key, `/v2/sandboxes/${sandboxID}/connect`, {
            timeout: seconds,
        });

    // Connecting within the 300 s paid at create costs nothing.
    expect((await connect(200)).status).toBe(200);
    // 600 s from now extends the paid 300 s by about 300 s.
    const extended = await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 600,
    });
    expect(extended.status).toBe(204);
    // A paused sandbox has given up its lease, so resuming pays it all.
    const paused = await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    expect(paused.status).toBe(204);
    expect((await connect(300)).status).toBe(201);

    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(3));
    for (const lease of e2b.leases()) {
        expect(lease.totalPrice).toBeCloseTo(LEASE_300S, 5);
    }
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 3 * LEASE_300S, 5);
});

test("scoped machines keys only reach their own sandboxes while machines:all reaches all account sandboxes", async () => {
    const e2b = stubE2b();
    const keyA = await sandboxKey();
    const keyB = await createTestApiKey({
        userId: keyA.userId,
        accountPermissions: ["machines"],
    });
    const allKey = await createTestApiKey({
        userId: keyA.userId,
        accountPermissions: ["machines:all"],
    });

    // Key A creates a sandbox; attempting to spoof key B as creator is ignored.
    const created = await createSandbox(keyA.key, {
        metadata: { pollinations_api_key_id: keyB.id },
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();

    // Simulate a pre-existing or dashboard-created sandbox with no creator key.
    e2b.sandboxes.push({
        sandboxID: "legacy-box",
        startedAt: inSeconds(-60),
        endAt: inSeconds(240),
        cpuCount: 2,
        memoryMB: 512,
        state: "running",
        metadata: { pollinations_user: keyA.userId },
    });

    // Key A only sees its own sandbox, not the dashboard/legacy sandbox.
    const listA = await (await call(keyA.key, "/v2/sandboxes")).json<
        { sandboxID: string }[]
    >();
    expect(listA.map((s) => s.sandboxID)).toEqual([sandboxID]);
    expect((await call(keyA.key, "/sandboxes/legacy-box")).status).toBe(404);

    // Key B (same user, scoped machines) cannot see or touch key A's sandbox,
    // even if it tries to pass key A's ID in the metadata filter.
    const spoofedFilter = new URLSearchParams({
        metadata: `pollinations_api_key_id=${keyA.id}`,
    });
    expect(
        await (await call(keyB.key, `/v2/sandboxes?${spoofedFilter}`)).json(),
    ).toEqual([]);
    expect((await call(keyB.key, `/sandboxes/${sandboxID}`)).status).toBe(404);
    expect((await post(keyB.key, `/sandboxes/${sandboxID}/pause`)).status).toBe(
        404,
    );
    expect(
        (
            await call(keyB.key, `/sandboxes/${sandboxID}`, {
                method: "DELETE",
            })
        ).status,
    ).toBe(404);

    // Account-wide machines:all sees and manages both key A's and legacy sandboxes.
    const listAll = await (await call(allKey.key, "/v2/sandboxes")).json<
        { sandboxID: string }[]
    >();
    expect(listAll.map((s) => s.sandboxID).sort()).toEqual(
        [sandboxID, "legacy-box"].sort(),
    );
    expect((await call(allKey.key, `/sandboxes/${sandboxID}`)).status).toBe(
        200,
    );
    expect((await call(allKey.key, "/sandboxes/legacy-box")).status).toBe(200);
    expect(
        (
            await call(allKey.key, `/sandboxes/${sandboxID}`, {
                method: "DELETE",
            })
        ).status,
    ).toBe(204);
});

test("the E2B CLI's deprecated v1 create and connect are paid the same way", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();

    const created = await post(owner.key, "/sandboxes", { templateID: "base" });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    expect(e2b.sandboxes[0].metadata).toEqual({
        pollinations_user: owner.userId,
        pollinations_api_key_id: owner.id,
    });
    const connected = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        timeout: 600,
    });
    expect(connected.status).toBe(200);

    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(2));
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 2 * LEASE_300S, 5);
});

test("E2B errors reach the caller and cost nothing", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();

    const refused = await createSandbox(owner.key, { templateID: "missing" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
        code: 400,
        message: "Template not found",
    });

    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const extended = await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 600,
    });
    expect(extended.status).toBe(404);

    // Only the lease E2B actually granted is paid for.
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - LEASE_300S, 8);
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(1));
});

test("a lease runs to the end of E2B's 24-hour run at the latest; resuming starts a new run", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    // The run ends 450 s from now: an hour's timeout pays the 150 s past the
    // paid 300 and keeps the sandbox for the rest, in a new run.
    e2b.sandboxes[0].startedAt = new Date(
        Date.now() - RUN_MS + 450_000,
    ).toISOString();

    const extended = await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 3600,
    });
    expect(extended.status).toBe(204);
    const [keep] = await keeps();
    expect(keep.sandboxId).toBe(sandboxID);
    expect(keep.until.getTime() - Date.now()).toBeCloseTo(3_600_000, -4);

    // E2B pauses the sandbox when the run ends; resuming pays a whole lease.
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    e2b.sandboxes[0].startedAt = new Date(Date.now() - RUN_MS).toISOString();
    const resumed = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        timeout: 300,
    });
    expect(resumed.status).toBe(201);

    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(3));
    expect(e2b.leases()[1].totalPrice).toBeCloseTo(LEASE_300S / 2, 5);
    expect(e2b.leases()[2].totalPrice).toBeCloseTo(LEASE_300S, 5);
    expect(await questPollen(owner.userId)).toBeCloseTo(
        10 - 2.5 * LEASE_300S,
        5,
    );
});

test("refuses keys without the scope, unpaid leases and closed endpoints", async () => {
    const e2b = stubE2b();

    const plain = await createTestApiKey({ user: { tierBalance: 10 } });
    const denied = await call(plain.key, "/v2/sandboxes");
    expect(denied.status).toBe(403);
    const { message } = await denied.json<{ message: string }>();
    expect(message).toContain("account:machines");
    // The link asks the owner to approve exactly the missing scope.
    expect(message).toContain(`/grant?id=${plain.id}&permission=machines`);

    // An empty wallet creates nothing. A key budget below the lease gets the
    // new sandbox killed before anything is charged.
    const broke = await sandboxKey(0);
    expect((await createSandbox(broke.key)).status).toBe(402);
    const capped = await sandboxKey(10, 0.001);
    const refused = await createSandbox(capped.key);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({
        code: 402,
        message: expect.stringContaining("budget"),
    });
    expect(e2b.sandboxes).toEqual([]);

    const owner = await sandboxKey();
    expect((await post(owner.key, "/sandboxes/sbx1/fork")).status).toBe(403);

    // A user may run eight sandboxes at once.
    for (let i = 0; i < 8; i++) {
        expect((await createSandbox(owner.key)).status).toBe(201);
    }
    expect((await createSandbox(owner.key)).status).toBe(429);
    expect(e2b.sandboxes).toHaveLength(8);
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(8));
});

test("sandbox create bursts are rejected before authentication on both API versions", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    for (const path of ["/sandboxes", "/v2/sandboxes"]) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai/alpha/e2b${path}`, {
                method: "POST",
                headers: { "x-api-key": "sk_invalid-test-only" },
            }),
            { ...env, ACTION_RATE_LIMITER: { limit } },
            ctx,
        );
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
        await waitOnExecutionContext(ctx);
    }
    expect(limit).toHaveBeenCalledTimes(2);
});

test("concurrent creates share one key budget even when the wallet covers both", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey(10, LEASE_300S);
    const results = await Promise.all([
        createSandbox(owner.key),
        createSandbox(owner.key),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 402]);
    expect(e2b.sandboxes).toHaveLength(1);
    expect(e2b.leases()).toHaveLength(1);
    expect(await keyBudget(owner.id)).toBe(0);
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - LEASE_300S, 8);
    expect(
        await env.DB.prepare(
            "SELECT count(*) FROM wallet_hold WHERE user_id = ?",
        )
            .bind(owner.userId)
            .first<number>("count(*)"),
    ).toBe(0);
});

test("a failed resume returns its key reservation for the next lease", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey(10, LEASE_300S);
    e2b.sandboxes.push(keptSandbox("paused", owner, { state: "paused" }));
    const path = "/v2/sandboxes/paused/connect";
    const providerFetch = globalThis.fetch;
    let heldBudget: number | null | undefined;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === E2B + path) {
            heldBudget = await keyBudget(owner.id);
            return new Response("resume failed", { status: 503 });
        }
        return providerFetch(request);
    });
    expect((await post(owner.key, path)).status).toBe(503);
    expect(heldBudget).toBe(0);
    expect(await keyBudget(owner.id)).toBeCloseTo(LEASE_300S, 8);
    expect(await questPollen(owner.userId)).toBe(10);
    vi.stubGlobal("fetch", providerFetch);
    expect((await post(owner.key, path)).status).toBe(201);
    expect(await keyBudget(owner.id)).toBe(0);
});

test("provider expiry frees a confirmed slot for the next create", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    for (let i = 0; i < 8; i++) {
        expect(
            (await createSandbox(owner.key, { autoPause: false })).status,
        ).toBe(201);
    }
    // The provider killed it on expiry, outside Gen’s delete route.
    e2b.sandboxes.pop();
    expect((await createSandbox(owner.key)).status).toBe(201);
    expect(e2b.sandboxes).toHaveLength(8);
});

test("v1 and v2 reconnect to a running sandbox without an action or capacity check", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const sandbox = keptSandbox("active", owner);
    e2b.sandboxes.push(sandbox);
    const limit = vi.fn(async () => ({ success: false }));
    const providerFetch = globalThis.fetch;
    const requests: string[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === E2B)
            requests.push(`${request.method} ${url.pathname}`);
        return providerFetch(request);
    });
    const connect = async (path: string) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai/alpha/e2b${path}`, {
                method: "POST",
                headers: { "x-api-key": owner.key },
            }),
            { ...env, ACTION_RATE_LIMITER: { limit } },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response.status;
    };
    for (const path of [
        "/sandboxes/active/connect",
        "/v2/sandboxes/active/connect",
    ]) {
        sandbox.state = "running";
        expect(await connect(path)).toBe(200);
        expect(requests.splice(0)).toEqual([
            "GET /sandboxes/active",
            `POST ${path}`,
        ]);
        expect(limit).not.toHaveBeenCalled();

        sandbox.state = "paused";
        expect(await connect(path)).toBe(429);
        expect(limit).toHaveBeenCalledWith({
            key: `sandbox-resume:user:${owner.userId}`,
        });
        expect(requests.splice(0)).toEqual(["GET /sandboxes/active"]);
        limit.mockClear();
    }
});

test.each([7, 8])(
    "a pause racing connect rechecks capacity and billing with %i other sandboxes",
    async (otherRunning) => {
        const e2b = stubE2b();
        const owner = await sandboxKey();
        const sandbox = keptSandbox("racing", owner);
        e2b.sandboxes.push(sandbox);
        const providerFetch = globalThis.fetch;
        let raced = false;
        vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => {
            const request = new Request(input, init);
            if (
                !raced &&
                request.url === `${E2B}/v2/sandboxes/racing/connect`
            ) {
                raced = true;
                sandbox.state = "paused";
                for (let i = 0; i < otherRunning; i++)
                    e2b.sandboxes.push(keptSandbox(`running${i}`, owner));
            }
            return providerFetch(request);
        });
        const before = await questPollen(owner.userId);
        const response = await post(owner.key, "/v2/sandboxes/racing/connect");
        const admitted = otherRunning < 8;
        expect(response.status).toBe(admitted ? 201 : 429);
        expect(sandbox.state).toBe(admitted ? "running" : "paused");
        expect(await questPollen(owner.userId)).toBeCloseTo(
            admitted ? before - LEASE_300S : before,
            7,
        );
    },
);

test.each([
    { outcome: "pause failed", deletes: 1, state: undefined },
    { outcome: "pause reply lost", deletes: 0, state: "paused" },
    { outcome: "lookup failed", deletes: 0, state: "running" },
    { outcome: "delete failed", deletes: 1, state: "running" },
])(
    "cleanup after an unexpected resume: $outcome",
    async ({ outcome, deletes: expectedDeletes, state }) => {
        const e2b = stubE2b();
        const owner = await sandboxKey();
        const sandbox = keptSandbox("racing", owner, {
            endAt: inSeconds(10),
        });
        e2b.sandboxes.push(sandbox);
        const providerFetch = globalThis.fetch;
        const sandboxUrl = `${E2B}/sandboxes/racing`;
        let deletes = 0;
        let pauseAttempted = false;
        vi.stubGlobal(
            "fetch",
            async (input: RequestInfo, init?: RequestInit) => {
                const request = new Request(input, init);
                if (request.url === `${E2B}/v2/sandboxes/racing/connect`)
                    sandbox.state = "paused";
                if (
                    outcome === "lookup failed" &&
                    pauseAttempted &&
                    request.method === "GET" &&
                    request.url === sandboxUrl
                )
                    return new Response("lookup failed", { status: 503 });
                if (request.url === `${sandboxUrl}/pause`) {
                    pauseAttempted = true;
                    if (outcome === "pause reply lost") {
                        await providerFetch(request);
                        throw new Error("Pause response lost");
                    }
                    return new Response("pause failed", { status: 503 });
                }
                if (request.url === sandboxUrl && request.method === "DELETE") {
                    deletes++;
                    if (outcome === "delete failed")
                        return new Response("delete failed", { status: 503 });
                }
                return providerFetch(request);
            },
        );
        const response = await post(owner.key, "/v2/sandboxes/racing/connect");
        if (outcome === "pause reply lost") {
            expect(response.status).toBe(500);
        } else {
            expect(response.status).toBe(502);
            expect(await response.json()).toMatchObject({
                message: expect.stringContaining("pause failed"),
            });
        }
        expect(deletes).toBe(expectedDeletes);
        expect(e2b.sandboxes[0]?.state).toBe(state);
        expect(await questPollen(owner.userId)).toBe(10);
        expect(e2b.leases()).toHaveLength(0);
        const holds = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM wallet_hold WHERE user_id = ?",
        )
            .bind(owner.userId)
            .first<number>("n");
        expect(holds).toBe(0);
    },
);

test.each(["create", "resume", "extend"])(
    "a rejected lease debit rolls back %s without billing the caller",
    async (operation) => {
        const e2b = stubE2b();
        const owner = await sandboxKey(10, 1);
        const endAt = inSeconds(60);
        if (operation !== "create") {
            e2b.sandboxes.push(
                keptSandbox("existing", owner, {
                    state: operation === "resume" ? "paused" : "running",
                    endAt,
                }),
            );
        }
        await env.DB.exec(
            `CREATE TRIGGER reject_lease BEFORE UPDATE OF tier_balance, pack_balance ON user BEGIN SELECT RAISE(ABORT, 'debit failed'); END;`,
        );
        try {
            const response =
                operation === "create"
                    ? await createSandbox(owner.key, { timeout: 3600 })
                    : await post(owner.key, "/v2/sandboxes/existing/connect", {
                          timeout: 300,
                      });
            expect(response.status).toBe(500);
            expect(await response.text()).not.toContain("debit failed");
            if (operation === "create") {
                expect(e2b.sandboxes).toHaveLength(0);
                expect(await keeps()).toHaveLength(0);
            } else if (operation === "resume") {
                expect(e2b.sandboxes[0].state).toBe("paused");
            } else {
                expect(e2b.sandboxes[0].state).toBe("running");
                expect(
                    Math.abs(
                        Date.parse(e2b.sandboxes[0].endAt) - Date.parse(endAt),
                    ),
                ).toBeLessThan(1500);
            }
            expect(await keyBudget(owner.id)).toBe(1);
            expect(await questPollen(owner.userId)).toBe(10);
            expect(e2b.leases()).toHaveLength(0);
            expect(
                await env.DB.prepare(
                    "SELECT id FROM wallet_hold WHERE user_id = ?",
                )
                    .bind(owner.userId)
                    .first(),
            ).toBeNull();
        } finally {
            await env.DB.exec("DROP TRIGGER reject_lease");
        }
    },
);

test("failed create releases the hold before DELETE and preserves the original error if DELETE fails", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey(10, 1);
    await env.DB.exec(
        `CREATE TRIGGER fail_kept_lease BEFORE INSERT ON sandbox_keep WHEN EXISTS (SELECT 1 FROM wallet_hold) BEGIN SELECT RAISE(ABORT, 'keep write failed'); END;`,
    );
    const providerFetch = globalThis.fetch;
    const countHolds = () =>
        env.DB.prepare("SELECT count(*) FROM wallet_hold WHERE user_id = ?")
            .bind(owner.userId)
            .first<number>("count(*)");
    let heldAtDelete: number | null | undefined;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        if (
            /^\/sandboxes\/sbx\d+$/.test(new URL(request.url).pathname) &&
            request.method === "DELETE"
        ) {
            heldAtDelete = await countHolds();
            return new Response("delete failed", { status: 503 });
        }
        return providerFetch(request);
    });
    try {
        const response = await createSandbox(owner.key, { timeout: 3600 });
        expect(response.status).toBe(500);
        expect(heldAtDelete).toBe(0);
        expect(await countHolds()).toBe(0);
        expect(await keyBudget(owner.id)).toBe(1);
        expect(e2b.leases()).toHaveLength(0);
        expect(await questPollen(owner.userId)).toBe(10);
    } finally {
        await env.DB.exec("DROP TRIGGER fail_kept_lease");
    }
});

test("a create and a resume share the last running slot across v1 and v2", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    for (let i = 0; i < 8; i++) {
        expect((await createSandbox(owner.key)).status).toBe(201);
    }
    const id = e2b.sandboxes[0].sandboxID;
    expect((await post(owner.key, `/sandboxes/${id}/pause`)).ok).toBe(true);
    const results = await Promise.all([
        post(owner.key, "/sandboxes", { templateID: "base" }),
        post(owner.key, `/v2/sandboxes/${id}/connect`),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([
        201, 429,
    ]);
    expect(e2b.sandboxes.filter((box) => box.state === "running")).toHaveLength(
        8,
    );
});

test("invisible and uncertain provider starts keep their slot until released", async () => {
    const slots = env.SANDBOX_CAPACITY.getByName(crypto.randomUUID());
    const running = Array.from({ length: 7 }, (_, i) => `running-${i}`);
    const inventory = async () => ({ running, stopped: [] as string[] });
    const ticket = await slots.reserve(null, inventory);
    if (!ticket) throw new Error("Expected the last slot to be available");
    expect(await slots.reserve(null, inventory)).toBeNull();
    await slots.finish(ticket, "just-created");
    expect(
        await slots.reserve(null, async () => ({
            running: [...running, "just-created"],
            stopped: [],
        })),
    ).toBeNull();
    expect(await slots.reserve(null, inventory)).toBeNull();
    await slots.stopped("just-created");
    expect(await slots.reserve(null, inventory)).toBeTruthy();
});

test("a timeout over 10 minutes keeps the sandbox, paying 10 minutes at a time", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const week = 7 * 86_400;

    const created = await createSandbox(owner.key, { timeout: 3600 });
    expect(created.status).toBe(201);
    const [sandbox] = e2b.sandboxes;
    const [keep] = await keeps();
    expect(keep).toMatchObject({
        sandboxId: sandbox.sandboxID,
        apiKeyId: owner.id,
    });
    expect(keep.until.getTime() - Date.now()).toBeCloseTo(3_600_000, -4);
    // E2B gets 10 minutes at a time, paid in advance.
    expect(Date.parse(sandbox.endAt) - Date.parse(sandbox.startedAt)).toBe(
        600_000,
    );
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 2 * LEASE_300S, 8);

    // Kept from the dashboard's session, the owner pays the renewals.
    const token = await signSessionToken(env, owner.userId);
    expect((await createSandbox(token, { timeout: week })).status).toBe(201);
    expect((await keeps())[1]).toMatchObject({
        sandboxId: e2b.sandboxes[1].sandboxID,
        apiKeyId: null,
    });

    // As on E2B, `endAt` says when the timeout ends, in the list and for
    // the one sandbox.
    expect((await createSandbox(owner.key)).status).toBe(201);
    const listed = await (await call(token, "/v2/sandboxes")).json<
        { endAt: string }[]
    >();
    expect(listed.map((sandbox) => Date.parse(sandbox.endAt))).toEqual([
        keep.until.getTime(),
        (await keeps())[1].until.getTime(),
        Date.parse(e2b.sandboxes[2].endAt),
    ]);
    const one = await call(owner.key, `/sandboxes/${sandbox.sandboxID}`);
    expect(Date.parse((await one.json<{ endAt: string }>()).endAt)).toBe(
        keep.until.getTime(),
    );
});

test("like E2B's timeout, a later timeout or a pause ends the keep, and connect never does", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const week = 7 * 86_400;
    const timeout = (seconds: number) =>
        post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
            timeout: seconds,
        });
    const connect = (seconds: number) =>
        post(owner.key, `/sandboxes/${sandboxID}/connect`, {
            timeout: seconds,
        });

    // Kept from now: 10 minutes paid, 300 s past the paid 300.
    expect((await timeout(week)).status).toBe(204);
    expect(await keeps()).toHaveLength(1);
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        590_000,
    );
    const connected = await connect(300);
    expect(connected.status).toBe(200);
    expect(await connected.json()).toMatchObject({
        sandboxID,
        domain: "pollinations.app",
    });
    expect(await keeps()).toHaveLength(1);
    expect((await timeout(300)).status).toBe(204);
    expect(await keeps()).toHaveLength(0);

    // A paused sandbox resumed with a long timeout is kept again.
    expect((await timeout(week)).status).toBe(204);
    expect(
        (await post(owner.key, `/sandboxes/${sandboxID}/pause`)).status,
    ).toBe(204);
    expect(await keeps()).toHaveLength(0);
    expect((await connect(week)).status).toBe(201);
    expect(await keeps()).toHaveLength(1);
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        590_000,
    );

    // A kept sandbox with a longer lease paid keeps all of it.
    e2b.sandboxes[0].endAt = inSeconds(5 * 3600);
    expect((await timeout(week)).status).toBe(204);
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        5 * 3600_000 - 10_000,
    );

    // Created for 300 s, kept for 300 s more, kept again 300 s past the 300 s
    // timeout, resumed for 600 s; the longer lease costs nothing.
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(4));
    const paid = e2b.leases().map((lease) => lease.totalPrice as number);
    expect(paid[0]).toBeCloseTo(LEASE_300S, 5);
    expect(paid[1]).toBeCloseTo(LEASE_300S, 4);
    expect(paid[2]).toBeCloseTo(LEASE_300S, 4);
    expect(paid[3]).toBeCloseTo(2 * LEASE_300S, 4);
});

test("the cron renews kept sandboxes until their timeout, resumes paused ones, and ends a keep whose key or owner is gone", async () => {
    const e2b = stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey();
    const other = await sandboxKey();
    const broke = await sandboxKey(0);
    const capped = await sandboxKey(10, 0);
    const revoked = await sandboxKey();
    await db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, revoked.id));
    // Kept from the dashboard, without a key.
    const viewer = await sandboxKey();
    const banned = await sandboxKey();
    await db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, banned.userId));
    const appKey = await sandboxKey();
    const noMachines = await createTestApiKey({ accountPermissions: [] });
    await db
        .update(apikey)
        .set({ metadata: JSON.stringify({ keyType: "publishable" }) })
        .where(eq(apikey.id, appKey.id));
    const sandbox = (
        sandboxID: string,
        userId: string,
        fields: Partial<Sandbox> = {},
    ) => ({
        sandboxID,
        startedAt: inSeconds(0),
        endAt: inSeconds(300),
        cpuCount: 2,
        memoryMB: 512,
        state: "running" as const,
        metadata: { pollinations_user: userId },
        ...fields,
    });
    e2b.sandboxes.push(
        sandbox("due", owner.userId),
        // Its run ends within the next lease, so it restarts.
        sandbox("old", owner.userId, {
            startedAt: inSeconds(300 - RUN_MS / 1000),
        }),
        sandbox("ended", owner.userId),
        sandbox("ending", other.userId),
        sandbox("paused", other.userId, {
            state: "paused",
            endAt: inSeconds(-600),
        }),
        sandbox("dashboard", viewer.userId),
        sandbox("later", other.userId, { endAt: inSeconds(1800) }),
        // Not kept.
        sandbox("unkept", broke.userId),
        sandbox("broke", broke.userId),
        sandbox("capped", capped.userId),
        sandbox("revoked", revoked.userId),
        sandbox("banned", banned.userId),
        sandbox("banned-key", banned.userId),
        sandbox("app-key", appKey.userId),
        sandbox("no-machines", noMachines.userId),
    );
    const until = new Date(Date.now() + 450_000);
    const month = new Date(Date.now() + 30 * 86_400_000);
    await db.insert(sandboxKeep).values([
        { sandboxId: "due", apiKeyId: owner.id, until: month },
        { sandboxId: "old", apiKeyId: owner.id, until: month },
        { sandboxId: "ended", apiKeyId: owner.id, until: new Date() },
        { sandboxId: "gone", apiKeyId: owner.id, until: month },
        { sandboxId: "ending", apiKeyId: other.id, until },
        { sandboxId: "paused", apiKeyId: other.id, until: month },
        { sandboxId: "later", apiKeyId: other.id, until: month },
        { sandboxId: "broke", apiKeyId: broke.id, until: month },
        { sandboxId: "capped", apiKeyId: capped.id, until: month },
        { sandboxId: "revoked", apiKeyId: revoked.id, until: month },
        { sandboxId: "dashboard", apiKeyId: null, until: month },
        { sandboxId: "banned", apiKeyId: null, until: month },
        { sandboxId: "banned-key", apiKeyId: banned.id, until: month },
        { sandboxId: "app-key", apiKeyId: appKey.id, until: month },
        { sandboxId: "no-machines", apiKeyId: noMachines.id, until: month },
    ]);
    const untouched = structuredClone(e2b.sandboxes.slice(6));
    untouched.unshift(structuredClone(e2b.sandboxes[2]));

    const ctx = createExecutionContext();
    await worker.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        env,
        ctx,
    );
    await waitOnExecutionContext(ctx);

    const [due, old, , ending, paused, dashboard] = e2b.sandboxes;
    expect(Date.parse(due.endAt) - Date.now()).toBeGreaterThan(590_000);
    expect(old.state).toBe("running");
    expect(Date.now() - Date.parse(old.startedAt)).toBeLessThan(10_000);
    expect(Date.parse(old.endAt) - Date.now()).toBeGreaterThan(590_000);
    // Renewed only up to its timeout.
    expect(Math.abs(Date.parse(ending.endAt) - until.getTime())).toBeLessThan(
        2000,
    );
    expect(paused.state).toBe("running");
    expect(Date.parse(paused.endAt) - Date.now()).toBeGreaterThan(590_000);
    expect(Date.parse(dashboard.endAt) - Date.now()).toBeGreaterThan(590_000);
    expect([e2b.sandboxes[2], ...e2b.sandboxes.slice(6)]).toEqual(untouched);

    // Kept on: the renewed, the waiting, and those whose key cannot pay now;
    // ended: the expired, the gone, those whose key is revoked, is an App Key
    // or may no longer run sandboxes, and the banned owner's, with or without
    // a key.
    expect((await keeps()).map((keep) => keep.sandboxId).sort()).toEqual([
        "broke",
        "capped",
        "dashboard",
        "due",
        "ending",
        "later",
        "old",
        "paused",
    ]);

    // The renewals pay for 300 s past the paid 300, the restart and the
    // resume for 600 s, and the ending sandbox for the 150 s left.
    expect(e2b.leases()).toHaveLength(5);
    const paid = Object.fromEntries(
        e2b.leases().map((lease) => [lease.requestPath, lease]),
    );
    const renewal = paid["/alpha/e2b/sandboxes/due/timeout"];
    expect(renewal).toMatchObject({ userId: owner.userId, apiKeyId: owner.id });
    expect(renewal.totalPrice).toBeCloseTo(LEASE_300S, 4);
    expect(paid["/alpha/e2b/sandboxes/old/connect"].totalPrice).toBeCloseTo(
        2 * LEASE_300S,
        4,
    );
    const last = paid["/alpha/e2b/sandboxes/ending/timeout"];
    expect(last).toMatchObject({ userId: other.userId, apiKeyId: other.id });
    expect(last.totalPrice).toBeCloseTo(LEASE_300S / 2, 4);
    expect(paid["/alpha/e2b/sandboxes/paused/connect"].totalPrice).toBeCloseTo(
        2 * LEASE_300S,
        4,
    );
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 3 * LEASE_300S, 4);
    const byOwner = paid["/alpha/e2b/sandboxes/dashboard/timeout"];
    expect(byOwner).toMatchObject({ userId: viewer.userId });
    expect(byOwner.totalPrice).toBeCloseTo(LEASE_300S, 4);
    expect(await questPollen(broke.userId)).toBe(0);
    expect(await questPollen(capped.userId)).toBe(10);
    expect(await questPollen(banned.userId)).toBe(10);
    expect(await questPollen(appKey.userId)).toBe(10);
});

test("the cron keeps a keep whose key D1 fails to read, and renews it next time", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    e2b.sandboxes.push({
        sandboxID: "due",
        startedAt: inSeconds(0),
        endAt: inSeconds(300),
        cpuCount: 2,
        memoryMB: 512,
        state: "running",
        metadata: { pollinations_user: owner.userId },
    });
    await drizzle(env.DB)
        .insert(sandboxKeep)
        .values({
            sandboxId: "due",
            apiKeyId: owner.id,
            until: new Date(Date.now() + 86_400_000),
        });
    const cron = async (bindings: typeof env) => {
        const ctx = createExecutionContext();
        await worker.scheduled(createScheduledController(), bindings, ctx);
        await waitOnExecutionContext(ctx);
    };

    // D1 fails the key's read, the one query that joins its BYOP client key.
    const DB = {
        prepare: (sql: string) => {
            if (sql.includes("byop_client_key")) {
                throw new Error("D1_ERROR: Network connection lost.");
            }
            return env.DB.prepare(sql);
        },
    } as D1Database;
    await cron({ ...env, DB });
    expect(await keeps()).toHaveLength(1);
    expect(e2b.leases()).toEqual([]);

    await cron(env);
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        590_000,
    );
    expect(await keeps()).toHaveLength(1);
});

test("the cron keeps the keeps while E2B blocks our team, and renews them after", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    e2b.sandboxes.push(
        {
            sandboxID: "due",
            startedAt: inSeconds(0),
            endAt: inSeconds(300),
            cpuCount: 2,
            memoryMB: 512,
            state: "running",
            metadata: {
                pollinations_user: owner.userId,
                pollinations_api_key_id: owner.id,
            },
        },
        {
            sandboxID: "paused",
            startedAt: inSeconds(-600),
            endAt: inSeconds(-60),
            cpuCount: 2,
            memoryMB: 512,
            state: "paused",
            metadata: { pollinations_user: owner.userId },
        },
    );
    const month = new Date(Date.now() + 30 * 86_400_000);
    await drizzle(env.DB)
        .insert(sandboxKeep)
        .values([
            { sandboxId: "due", apiKeyId: owner.id, until: month },
            { sandboxId: "paused", apiKeyId: owner.id, until: month },
        ]);
    const cron = async () => {
        const ctx = createExecutionContext();
        await worker.scheduled(createScheduledController(), env, ctx);
        await waitOnExecutionContext(ctx);
    };

    // Like E2B for a blocked team: reads still work, changes are refused.
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        return new URL(request.url).origin === E2B && request.method === "POST"
            ? Response.json(
                  { code: 403, message: "team is blocked" },
                  { status: 403 },
              )
            : stubbed(input, init);
    });
    const refusal = await post(owner.key, "/sandboxes/due/pause");
    expect(refusal.status).toBe(502);
    const refusalBody = await refusal.text();
    expect(refusalBody).toContain("E2B request failed (403)");
    expect(refusalBody).not.toContain("team is blocked");
    await cron();
    expect(await keeps()).toHaveLength(2);
    expect(e2b.leases()).toEqual([]);

    vi.stubGlobal("fetch", stubbed);
    await cron();
    expect(await keeps()).toHaveLength(2);
    for (const sandbox of e2b.sandboxes) {
        expect(sandbox.state).toBe("running");
        expect(Date.parse(sandbox.endAt) - Date.now()).toBeGreaterThan(590_000);
    }
});

test("the account owner's session token runs sandboxes without a key scope", async () => {
    stubE2b();
    const { userId } = await createTestApiKey({ user: { tierBalance: 10 } });
    const token = await signSessionToken(env, userId);

    expect((await call(token, "/v2/sandboxes")).status).toBe(200);
    expect((await createSandbox(token)).status).toBe(201);
});

test("anyone can read the prices, and they match what gen charges", async () => {
    stubE2b();
    const response = await SELF.fetch(
        "https://gen.pollinations.ai/alpha/e2b/pricing",
    );
    expect(response.status).toBe(200);
    const pricing = await response.json<{
        maxRunning: number;
        vcpuSecond: number;
        gibSecond: number;
        templates: Record<string, { cpuCount: number; memoryMB: number }>;
    }>();
    expect(pricing).toMatchObject({
        maxRunning: 8,
        templates: {
            "pollinations-large": {
                provider: "e2b",
                cpuCount: 4,
                memoryMB: 8192,
            },
        },
    });
    // The fake's 2 vCPU, 512 MiB sandbox for 300 s.
    expect(
        300 * (2 * pricing.vcpuSecond + 0.5 * pricing.gibSecond),
    ).toBeCloseTo(LEASE_300S, 12);
});

test("the pollinations templates come logged in with a key from enter's key API", async () => {
    const e2b = stubE2b();
    const owner = await createTestApiKey({
        accountPermissions: ["profile", "usage", "machines", "keys"],
        user: { tierBalance: 10 },
    });

    // Other templates get no login.
    await createSandbox(owner.key);
    expect(e2b.files).toEqual([]);

    const created = await createSandbox(owner.key, {
        templateID: "pollinations",
    });
    const { sandboxID, ...rest } = await created.json<{ sandboxID: string }>();
    // An unlimited caller's login is unlimited too: nothing to fund.
    expect(rest).not.toHaveProperty("notice");
    expect(e2b.files).toMatchObject([
        {
            sandboxID,
            path: "/home/user/.pollinations/credentials.isolated-staging.json",
            username: "user",
            accessToken: "envd",
        },
    ]);
    // The test stub of enter answers with the request it got as the key.
    const { apiKey } = JSON.parse(e2b.files[0].content);
    expect(JSON.parse(apiKey)).toEqual({
        authorization: `Bearer ${owner.key}`,
        body: {
            name: `polli-sandbox-${sandboxID}`,
            type: "secret",
            accountPermissions: ["profile", "usage", "machines"],
        },
    });

    // The large size is the same image, so it comes logged in too.
    const large = await createSandbox(owner.key, {
        templateID: "pollinations-large",
    });
    const { sandboxID: largeID } = await large.json<{ sandboxID: string }>();
    expect(e2b.files.map((file) => file.sandboxID)).toEqual([
        sandboxID,
        largeID,
    ]);
});

test("a caller with a budget logs the box in with its own permissions and a budget of 0", async () => {
    const e2b = stubE2b();
    // A narrow key like Mama Barbara's old sign-ins, with a budget.
    const owner = await createTestApiKey({
        accountPermissions: ["machines", "keys"],
        pollenBudget: 5,
        user: { tierBalance: 10 },
    });

    const created = await createSandbox(owner.key, {
        templateID: "pollinations",
    });
    expect(created.status).toBe(201);
    const { notice } = await created.json<{ notice: string }>();
    const { apiKey } = JSON.parse(e2b.files[0].content);
    // Rent bills the caller's budget, so the caller keeps it all.
    expect(JSON.parse(apiKey).body).toMatchObject({
        accountPermissions: ["machines"],
        pollenBudget: 0,
    });
    expect(notice).toMatch(
        /^This sandbox's polli login has a budget of \$0, because the key that created the sandbox has a budget\. Give the login a budget at https:\/\/\S+\/edit-key\?id=enter-stub-key&ref=sandbox_key_budget\.$/,
    );
});

const SECRET = "a-webhook-secret-of-32-characters";

// A shared port's own host, as a webhook would reach it.
const visit = (
    host: string,
    path = "/",
    init: RequestInit & { headers?: Record<string, string> } = {},
) =>
    SELF.fetch(`https://${host}${path}`, {
        ...init,
        headers: { "x-pollinations-secret": SECRET, ...init.headers },
    });

const sharePort = (
    key: string,
    sandboxID: string,
    port: number,
    body: Record<string, unknown> = { secret: SECRET },
) =>
    call(key, `/sandboxes/${sandboxID}/ports/${port}`, {
        method: "PUT",
        body: JSON.stringify(body),
    });

test("only hosts of the form <port>-<sandbox id> under the sandbox domain name a port", () => {
    expect(sandboxPortHost(env, "8080-ixyz123.pollinations.app")).toEqual({
        port: 8080,
        sandboxID: "ixyz123",
    });
    const azure = "70989a85-0e4f-4b6e-9a1c-2f3d4e5f6a7b";
    expect(sandboxPortHost(env, `8022-${azure}.pollinations.app`)).toEqual({
        port: 8022,
        sandboxID: azure,
    });
    for (const host of [
        "gen.pollinations.ai",
        "pollinations.app",
        "8080-ixyz123--staging.pollinations.app",
        "ixyz123.pollinations.app",
        "0-ixyz123.pollinations.app",
        "65536-ixyz123.pollinations.app",
        "8080-ixyz123.a.pollinations.app",
        "8080-ixyz123.pollinations.app.evil",
        "8080-ixyz-123.pollinations.app",
        "8080-ixyz123.notpollinations.app",
    ]) {
        expect(sandboxPortHost(env, host), host).toBeNull();
    }
    const staging = { ...env, ENVIRONMENT: "staging" as const };
    for (const sandboxID of ["ixyz123", azure]) {
        expect(
            sandboxPortHost(
                staging,
                `8080-${sandboxID}--staging.pollinations.app`,
            ),
        ).toEqual({ port: 8080, sandboxID });
        expect(
            sandboxPortHost(staging, `8080-${sandboxID}.pollinations.app`),
        ).toBeNull();
    }
    expect(
        sandboxPortHost(staging, "8080-ixyz123.staging.pollinations.app"),
    ).toBeNull();
});

test("isolated staging cannot see a legacy sandbox even for the same owner", async () => {
    const e2b = stubE2b();
    const email = "sandbox-isolated@test.local";
    const owner = await createTestApiKey({
        accountPermissions: ["machines", "keys"],
        user: { tierBalance: 10, email },
    });
    expect((await createSandbox(owner.key)).status).toBe(201);
    const legacy = e2b.sandboxes[0].sandboxID;
    const isolated = {
        ...env,
        ENVIRONMENT: "staging" as const,
        BETTER_AUTH_URL: "https://enter.pollinations.dev",
        STAGING_ALLOWED_EMAILS: email,
        SANDBOX_DOMAIN: "",
    };
    const request = async (path: string, method = "GET") => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.dev/alpha/e2b${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${owner.key}`,
                    "content-type": "application/json",
                },
                body:
                    method === "POST"
                        ? JSON.stringify({
                              templateID: "pollinations",
                              envVars: { POLLINATIONS_ENV: "production" },
                              timeout: 600,
                              metadata: { pollinations_user: owner.userId },
                          })
                        : undefined,
            }),
            isolated,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };
    expect(await (await request("/v2/sandboxes")).json()).toEqual([]);
    expect((await request(`/sandboxes/${legacy}`, "DELETE")).status).toBe(404);
    expect((await request("/sandboxes", "POST")).status).toBe(201);
    const created = e2b.sandboxes[1].sandboxID;
    expect(e2b.sandboxes[1].envVars?.POLLINATIONS_ENV).toBe("isolated-staging");
    expect(e2b.files[0]?.path).toBe(
        "/home/user/.pollinations/credentials.isolated-staging.json",
    );
    expect(await (await request("/v2/sandboxes")).json()).toMatchObject([
        { sandboxID: created },
    ]);
    expect((await request(`/sandboxes/${created}`, "DELETE")).status).toBe(204);
    expect(e2b.sandboxes.map((box) => box.sandboxID)).toEqual([legacy]);
});

test("staging SDK IDs route single-level hosts while provider, keep and port IDs stay raw", async () => {
    const e2b = stubE2b();
    const ownerEmail = "sandbox-staging-owner@test.local";
    const otherEmail = "sandbox-staging-other@test.local";
    const owner = await createTestApiKey({
        accountPermissions: ["machines"],
        user: { tierBalance: 10, email: ownerEmail },
    });
    const other = await createTestApiKey({
        accountPermissions: ["machines"],
        user: { tierBalance: 10, email: otherEmail },
    });
    const staging = {
        ...env,
        ENVIRONMENT: "staging" as const,
        STAGING_ALLOWED_EMAILS: `${ownerEmail},${otherEmail}`,
    };
    const fetchStaging = async (url: string, init: RequestInit = {}) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(url, init),
            staging,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };
    const api = (
        path: string,
        body?: unknown,
        key = owner.key,
        method = "POST",
    ) =>
        fetchStaging(`https://staging.gen.pollinations.ai/alpha/e2b${path}`, {
            method,
            headers: { "x-api-key": key, "content-type": "application/json" },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const created = await api("/v2/sandboxes", {
        templateID: "base",
        timeout: 1800,
    });
    expect(created.status).toBe(201);
    const { sandboxID, domain } = await created.json<{
        sandboxID: string;
        domain: string;
    }>();
    const rawID = e2b.sandboxes[0].sandboxID;
    expect(sandboxID).toBe(`${rawID}--staging`);
    expect(domain).toBe("pollinations.app");
    expect(await keeps()).toMatchObject([{ sandboxId: rawID }]);
    const path = `/sandboxes/${sandboxID}`;
    expect(
        await (await api(path, undefined, owner.key, "GET")).json(),
    ).toMatchObject({ sandboxID, domain });
    expect(
        await (await api("/v2/sandboxes", undefined, owner.key, "GET")).json(),
    ).toMatchObject([{ sandboxID, domain }]);
    expect((await api(path, undefined, other.key, "GET")).status).toBe(404);
    const share = await api(
        `${path}/ports/8080`,
        { secret: SECRET },
        owner.key,
        "PUT",
    );
    expect(await share.json()).toEqual({
        url: `https://8080-${sandboxID}.${domain}`,
    });
    expect(await drizzle(env.DB).select().from(sandboxPort)).toMatchObject([
        { sandboxId: rawID },
    ]);
    expect((await api(`${path}/pause`)).status).toBe(204);
    expect(await keeps()).toEqual([]);

    const url = `https://8080-${sandboxID}.${domain}/hello`;
    expect((await fetchStaging(url)).status).toBe(403);
    expect(e2b.sandboxes[0].state).toBe("paused");
    expect(e2b.portRequests).toEqual([]);
    const awake = await fetchStaging(url, {
        headers: {
            "x-pollinations-secret": SECRET,
            "e2b-sandbox-id": sandboxID,
        },
    });
    expect(await awake.text()).toBe("port 8080 says hi");
    expect(e2b.portRequests).toMatchObject([
        { host: `8080-${rawID}.e2b.app`, sandboxID: rawID },
    ]);
    const connected = await api(`/v2/sandboxes/${sandboxID}/connect`, {
        timeout: 1800,
    });
    expect(await connected.json()).toMatchObject({ sandboxID, domain });
    expect(await keeps()).toMatchObject([{ sandboxId: rawID }]);
    expect((await api(`${path}/timeout`, { timeout: 900 })).status).toBe(204);
    expect(
        await (
            await api(`/sandboxes/${rawID}`, undefined, owner.key, "GET")
        ).json(),
    ).toMatchObject({ sandboxID });
    expect(
        (await api(`${path}/ports/8080`, undefined, owner.key, "DELETE"))
            .status,
    ).toBe(204);
    expect(await drizzle(env.DB).select().from(sandboxPort)).toEqual([]);
    expect((await api(`${path}/pause`)).status).toBe(204);
    expect(await keeps()).toEqual([]);
    expect((await api(path, undefined, owner.key, "DELETE")).status).toBe(204);
    expect(e2b.sandboxes).toEqual([]);
});

test("a flood of made-up sandbox IDs is refused before D1, and a served sandbox still answers", async () => {
    stubE2b();
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    expect((await sharePort(owner.key, sandboxID, 3000)).status).toBe(200);
    const real = `3000-${sandboxID}.pollinations.app`;
    expect((await visit(real)).status).toBe(200);

    const ctx = createExecutionContext();
    const guess = (id: string, port = 3000) =>
        servePort(
            new Request(`https://${port}-${id}.pollinations.app/`),
            {
                ...env,
                UNKNOWN_SANDBOX_RATE_LIMITER: {
                    limit: async () => ({ success: false }),
                },
            },
            ctx,
            { port, sandboxID: id },
        );
    const cache = await caches.open("sandbox-ports");
    const memo = "https://sandbox-ports.internal";
    const prepare = vi.spyOn(env.DB, "prepare");
    try {
        expect((await guess("madeupone")).status).toBe(404);
        await waitOnExecutionContext(ctx);

        // Port hosts, envd's port of an Azure-shaped ID and the SDK proxy
        // all stop before D1 while the flood lasts.
        prepare.mockClear();
        expect((await guess("madeuptwo")).status).toBe(429);
        const azure = "70989a85-0e4f-4b6e-9a1c-2f3d4e5f6a7b";
        expect((await guess(azure, 49983)).status).toBe(429);
        const proxied = await SELF.fetch(
            "https://gen.pollinations.ai/alpha/e2b/sandbox/health",
            {
                headers: {
                    "e2b-sandbox-id": "madeupthree",
                    "e2b-sandbox-port": "49983",
                },
            },
        );
        expect(proxied.status).toBe(429);
        expect(prepare).not.toHaveBeenCalled();
        expect((await visit(real)).status).toBe(200);

        // A sandbox in use renews its hour instead of dropping out of it.
        await cache.put(
            `${memo}/served/${sandboxID}`,
            new Response("0", { headers: { "Cache-Control": "max-age=60" } }),
        );
        expect((await visit(real)).status).toBe(200);
        await vi.waitFor(async () => {
            const renewed = await cache.match(`${memo}/served/${sandboxID}`);
            expect(Number(await renewed?.text())).toBeGreaterThan(0);
        });
    } finally {
        prepare.mockRestore();
        // The cache outlives a test; the flood must not reach the next one.
        await cache.delete(`${memo}/unknown-flood`);
    }
});

test("a shared port wakes its paused sandbox, paid in advance by the key that shared it", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const other = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();

    // Only the owner can share it, and only with a secret.
    expect((await sharePort(other.key, sandboxID, 3000)).status).toBe(404);
    for (const body of [
        {},
        { secret: "too-short" },
        { secret: SECRET, header: "Authorization" },
    ]) {
        const refused = await sharePort(owner.key, sandboxID, 3000, body);
        expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    const shared = await sharePort(owner.key, sandboxID, 3000);
    expect(shared.status).toBe(200);
    expect(await shared.json()).toEqual({
        url: `https://3000-${sandboxID}.pollinations.app`,
    });

    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const host = `3000-${sandboxID}.pollinations.app`;
    // Without the secret, a request wakes nothing and costs nothing.
    for (const secret of ["", "a-wrong-secret-of-32-characters!"]) {
        const refused = await visit(host, "/", {
            headers: { "x-pollinations-secret": secret },
        });
        expect(refused.status).toBe(403);
        expect(await refused.text()).toBe(
            "This port needs the secret it was shared with in x-pollinations-secret.\n",
        );
    }
    expect(e2b.sandboxes[0].state).toBe("paused");
    expect(e2b.portRequests).toEqual([]);
    const response = await visit(host, "/hello?x=1", {
        method: "POST",
        body: "hi",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-app")).toBe("echo");
    expect(await response.text()).toBe("port 3000 says hi");
    expect(e2b.sandboxes[0].state).toBe("running");
    expect(e2b.portRequests).toEqual([
        {
            host: `3000-${sandboxID}.e2b.app`,
            method: "POST",
            path: "/hello?x=1",
            trafficToken: "traffic",
            body: "hi",
        },
    ]);

    // The wake is a connect, paid like the owner's own; requests inside the
    // lease pay nothing more, and still need the secret.
    await (await visit(host, "/again")).text();
    expect(e2b.portRequests).toHaveLength(2);
    const unsigned = await visit(host, "/", {
        headers: { "x-pollinations-secret": "" },
    });
    expect(unsigned.status).toBe(403);
    expect(e2b.portRequests).toHaveLength(2);
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(2));
    const wake = e2b.leases()[1];
    expect(wake).toMatchObject({
        requestPath: `/alpha/e2b/sandboxes/${sandboxID}/connect`,
        userId: owner.userId,
        apiKeyId: owner.id,
    });
    expect(wake.totalPrice).toBeCloseTo(LEASE_300S, 5);
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 2 * LEASE_300S, 5);

    // A sandbox its owner paused inside the cached lease wakes again, and
    // still gets the request, whichever 502 E2B's edge answers.
    e2b.edge.htmlFor502 = true;
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const head = await visit(host, "/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(e2b.sandboxes[0].state).toBe("running");
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(3));
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const again = await visit(host, "/update", {
        method: "POST",
        body: "again",
    });
    expect(await again.text()).toBe("port 3000 says hi");
    expect(e2b.sandboxes[0].state).toBe("running");
    expect(e2b.portRequests.at(-1)).toMatchObject({
        path: "/update",
        body: "again",
    });
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(4));
});

test("a WebSocket to a shared port wakes the sandbox and passes through", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    await sharePort(owner.key, sandboxID, 8022);
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);

    const response = await visit(`8022-${sandboxID}.pollinations.app`, "/", {
        headers: { upgrade: "websocket" },
    });
    expect(response.status).toBe(101);
    expect(e2b.sandboxes[0].state).toBe("running");
    expect(e2b.portRequests).toMatchObject([{ trafficToken: "traffic" }]);
    const socket = response.webSocket;
    if (!socket) throw new Error("no WebSocket");
    socket.accept();
    const reply = new Promise((resolve) =>
        socket.addEventListener("message", (event) => resolve(event.data)),
    );
    socket.send("SSH-2.0-OpenSSH_9.6");
    expect(await reply).toBe("echo SSH-2.0-OpenSSH_9.6");
    socket.close();
});

test("a cold shared-port cache does not buy more time before the lease is nearly over", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
        const endAt = new Date(now + 180_000).toISOString();
        e2b.sandboxes.push(keptSandbox("coldlease", owner, { endAt }));
        await sharePort(owner.key, "coldlease", 8080);
        const balance = await questPollen(owner.userId);

        expect(
            await (await visit("8080-coldlease.pollinations.app")).text(),
        ).toBe("port 8080 says hi");
        expect(e2b.sandboxes[0].endAt).toBe(endAt);
        expect(await questPollen(owner.userId)).toBe(balance);
        expect(e2b.leases()).toEqual([]);

        // The cached lease must end at the time already paid, not at now + 300s.
        vi.setSystemTime(now + 121_000);
        expect((await visit("8080-coldlease.pollinations.app")).status).toBe(
            200,
        );
        expect(Date.parse(e2b.sandboxes[0].endAt)).toBe(now + 421_000);
        await vi.waitFor(() => expect(e2b.leases()).toHaveLength(1));
        expect(await questPollen(owner.userId)).toBeLessThan(balance);

        // A longer upstream lease must not turn this token-only connect into
        // a new keep paid by the key that shared the port.
        const portPayer = await createTestApiKey({
            userId: owner.userId,
            accountPermissions: ["machines:all"],
        });
        const longEndAt = inSeconds(610);
        const until = new Date(
            Math.floor(Date.now() / 1000) * 1000 + 86_400_000,
        );
        e2b.sandboxes.push(
            keptSandbox("longlease", owner, { endAt: longEndAt }),
        );
        await drizzle(env.DB).insert(sandboxKeep).values({
            sandboxId: "longlease",
            apiKeyId: owner.id,
            until,
            idleTimeout: 900,
        });
        await sharePort(portPayer.key, "longlease", 8080);
        const beforeLongVisit = await questPollen(owner.userId);
        expect((await visit("8080-longlease.pollinations.app")).status).toBe(
            200,
        );
        expect(e2b.sandboxes[1].endAt).toBe(longEndAt);
        expect(await questPollen(owner.userId)).toBe(beforeLongVisit);
        expect(e2b.leases()).toHaveLength(1);
        expect(
            (await keeps()).find((keep) => keep.sandboxId === "longlease"),
        ).toMatchObject({
            apiKeyId: owner.id,
            until,
            idleTimeout: 900,
        });

        // Reading the sandbox again inside connect, after the wake lock read
        // it, can take time. The token-only connect must not turn that delay
        // into a lease charge.
        const delayedEndAt = inSeconds(120.5);
        e2b.sandboxes.push(
            keptSandbox("latencylease", owner, { endAt: delayedEndAt }),
        );
        await sharePort(owner.key, "latencylease", 8080);
        const beforeDelayedVisit = await questPollen(owner.userId);
        const providerFetch = globalThis.fetch;
        let reads = 0;
        vi.stubGlobal(
            "fetch",
            async (input: RequestInfo, init?: RequestInit) => {
                const request = new Request(input, init);
                if (
                    request.method === "GET" &&
                    request.url === `${E2B}/sandboxes/latencylease`
                ) {
                    if (++reads === 3) vi.setSystemTime(Date.now() + 1000);
                }
                return providerFetch(request);
            },
        );
        expect((await visit("8080-latencylease.pollinations.app")).status).toBe(
            200,
        );
        expect(reads).toBe(3);
        expect(e2b.sandboxes[2].endAt).toBe(delayedEndAt);
        expect(await questPollen(owner.userId)).toBe(beforeDelayedVisit);
        expect(e2b.leases()).toHaveLength(1);
    } finally {
        vi.useRealTimers();
    }
});

test("an idle pause racing a shared-port connect gets a full resumed lease and discards the old expiry", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
        const sandbox = keptSandbox("racedlease", owner, {
            endAt: inSeconds(610),
        });
        e2b.sandboxes.push(sandbox);
        await sharePort(owner.key, sandbox.sandboxID, 8080);
        const balance = await questPollen(owner.userId);
        const providerFetch = globalThis.fetch;
        let reads = 0;
        let pausedBetweenReads = false;
        vi.stubGlobal(
            "fetch",
            async (input: RequestInfo, init?: RequestInit) => {
                const request = new Request(input, init);
                if (
                    request.method === "GET" &&
                    request.url === `${E2B}/sandboxes/racedlease` &&
                    ++reads === 2
                ) {
                    sandbox.state = "paused";
                    sandbox.endAt = inSeconds(0);
                    pausedBetweenReads = true;
                }
                return providerFetch(request);
            },
        );

        const host = "8080-racedlease.pollinations.app";
        expect(await (await visit(host)).text()).toBe("port 8080 says hi");
        expect(pausedBetweenReads).toBe(true);
        expect(sandbox.state).toBe("running");
        expect(Date.parse(sandbox.startedAt)).toBe(now);
        expect(Date.parse(sandbox.endAt)).toBe(now + 300_000);
        expect(await questPollen(owner.userId)).toBeCloseTo(
            balance - LEASE_300S,
            7,
        );

        // The 610s lease was given up by the pause. The new 300s lease needs
        // renewing when only 59s remain, even though the old expiry is far away.
        vi.setSystemTime(now + 241_000);
        expect(await (await visit(host)).text()).toBe("port 8080 says hi");
        expect(Date.parse(sandbox.endAt)).toBe(now + 541_000);
        const price = LEASE_300S * (1 + 241 / 300);
        expect(await questPollen(owner.userId)).toBeCloseTo(balance - price, 7);
        await vi.waitFor(() =>
            expect(
                e2b
                    .leases()
                    .reduce((sum, event) => sum + Number(event.totalPrice), 0),
            ).toBeCloseTo(price, 7),
        );
    } finally {
        vi.useRealTimers();
    }
});

test("ports of team sandboxes without a Pollinations owner are not forwarded", async () => {
    const e2b = stubE2b();
    e2b.sandboxes.push(
        keptSandbox("teamonly", "", { metadata: {} }),
        keptSandbox("emptyowner", ""),
    );
    for (const id of ["teamonly", "emptyowner"]) {
        for (const port of [8080, 49983]) {
            expect((await visit(`${port}-${id}.pollinations.app`)).status).toBe(
                404,
            );
        }
    }
    expect(e2b.portRequests).toEqual([]);
});

test("an unshared port is served like E2B's own host and wakes nothing, nor does a gone sandbox", async () => {
    const e2b = stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const host = `4000-${sandboxID}.pollinations.app`;
    const noSecret = { headers: { "x-pollinations-secret": "" } };

    const unshared = await visit(host, "/", noSecret);
    expect(await unshared.text()).toBe("port 4000 says hi");
    // So is envd's, which checks its own token and can't be shared.
    const envd = await visit(`49983-${sandboxID}.pollinations.app`, "/health");
    expect(await envd.text()).toBe("port 49983 says hi");
    expect((await sharePort(owner.key, sandboxID, 49983)).status).toBe(400);
    // Only gen's sandboxes are served.
    for (const port of [4000, 49983]) {
        const elsewhere = await visit(`${port}-elsewhere.pollinations.app`);
        expect(elsewhere.status).toBe(404);
    }

    // An unshare in another isolate ends the secret here within 30 seconds;
    // until then the isolate reads no share from D1.
    await sharePort(owner.key, sandboxID, 4000);
    expect(await (await visit(host)).text()).toBe("port 4000 says hi");
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
        expect((await visit(host, "/", noSecret)).status).toBe(403);
        await db.delete(sandboxPort);
        vi.setSystemTime(now + 29_000);
        expect((await visit(host, "/", noSecret)).status).toBe(403);
        vi.setSystemTime(now + 31_000);
        expect((await visit(host, "/", noSecret)).status).toBe(200);
    } finally {
        vi.useRealTimers();
    }

    // Sharing and unsharing take effect at once in the isolate that does it.
    await sharePort(owner.key, sandboxID, 4000);
    expect((await visit(host, "/", noSecret)).status).toBe(403);
    const unshare = await call(
        owner.key,
        `/sandboxes/${sandboxID}/ports/4000`,
        {
            method: "DELETE",
        },
    );
    expect(unshare.status).toBe(204);
    expect((await visit(host, "/", noSecret)).status).toBe(200);
    expect(await db.select().from(sandboxPort)).toEqual([]);
    expect(e2b.portRequests.map((r) => [r.host, r.trafficToken])).toEqual([
        [`4000-${sandboxID}.e2b.app`, null],
        [`49983-${sandboxID}.e2b.app`, null],
        [`4000-${sandboxID}.e2b.app`, "traffic"],
        [`4000-${sandboxID}.e2b.app`, null],
        [`4000-${sandboxID}.e2b.app`, null],
    ]);

    // A paused sandbox's unshared port answers as E2B's does, and stays paused.
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    expect((await visit(host)).status).toBe(502);
    expect(e2b.sandboxes[0].state).toBe("paused");

    // A killed sandbox's port stops being shared.
    await sharePort(owner.key, sandboxID, 4001);
    await call(owner.key, `/sandboxes/${sandboxID}`, { method: "DELETE" });
    expect((await visit(`4001-${sandboxID}.pollinations.app`)).status).toBe(
        404,
    );
    expect(await db.select().from(sandboxPort)).toEqual([]);
});

test("a cached share whose payer is gone leaves a newer share in place", async () => {
    stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey();
    const created = await createSandbox(owner.key);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const host = `4000-${sandboxID}.pollinations.app`;
    await sharePort(owner.key, sandboxID, 4000);
    const noSecret = { headers: { "x-pollinations-secret": "" } };
    expect((await visit(host, "/", noSecret)).status).toBe(403);

    // Another isolate reshares the port from the dashboard, then the key that
    // paid for the cached share is deleted.
    await db.update(sandboxPort).set({ apiKeyId: null });
    await db.delete(apikey).where(eq(apikey.id, owner.id));
    expect((await visit(host)).status).toBe(404);
    expect(await (await visit(host)).text()).toBe("port 4000 says hi");
    expect(
        await db.select({ apiKeyId: sandboxPort.apiKeyId }).from(sandboxPort),
    ).toEqual([{ apiKeyId: null }]);
});

test.each(
    [
        {
            reason: "INSUFFICIENT_BALANCE",
            tierBalance: 0.0003,
            packBalance: 0.0004,
            budget: 1,
            path: "/top-up",
            ownerDetails: ["One balance must cover"],
            accountAmounts: ["$0.0003", "$0.0004"],
        },
        {
            reason: "KEY_BUDGET_EXHAUSTED",
            tierBalance: 1,
            packBalance: 0,
            budget: 0.0007,
            path: "/edit-key",
            ownerDetails: ["$0.0007"],
            accountAmounts: [],
        },
        {
            reason: "QUEST_POLLEN_ONLY",
            tierBalance: 0.0003,
            packBalance: 1,
            budget: 1,
            path: "/edit-key",
            ownerDetails: ["Quest balance"],
            accountAmounts: ["$0.0003"],
        },
        {
            reason: "QUEST_POLLEN_RESTRICTED",
            tierBalance: 1,
            packBalance: 0,
            budget: 1,
            path: "/top-up",
            ownerDetails: ["Quest balance", "locked"],
            accountAmounts: [],
        },
    ].flatMap((scenario) =>
        [false, true].map((usage) => ({ ...scenario, usage })),
    ),
)(
    "a refused wake protects $reason details with account:usage=$usage",
    async ({
        reason,
        tierBalance,
        packBalance,
        budget,
        path,
        ownerDetails,
        accountAmounts,
        usage,
    }) => {
        const e2b = stubE2b();
        const db = drizzle(env.DB);
        const owner = await createTestApiKey({
            accountPermissions: usage ? ["machines", "usage"] : ["machines"],
            pollenBudget: budget,
            questPollenOnly: reason === "QUEST_POLLEN_ONLY",
            user: { tierBalance, packBalance },
        });
        if (reason === "QUEST_POLLEN_RESTRICTED") {
            await db
                .update(user)
                .set({ questPollenRestricted: true })
                .where(eq(user.id, owner.userId));
        }
        e2b.sandboxes.push({
            sandboxID: "asleep",
            startedAt: inSeconds(-600),
            endAt: inSeconds(-300),
            cpuCount: 2,
            memoryMB: 512,
            state: "paused",
            metadata: {
                pollinations_user: owner.userId,
                pollinations_api_key_id: owner.id,
            },
        });
        expect((await sharePort(owner.key, "asleep", 4002)).status).toBe(200);

        const visitor = await visit("4002-asleep.pollinations.app");
        expect(visitor.status).toBe(402);
        expect(await visitor.text()).toBe(
            "This sandbox couldn't start. Contact its owner.\n",
        );

        const retry = await post(owner.key, "/sandboxes/asleep/connect", {
            timeout: 300,
        });
        expect(retry.status).toBe(402);
        const refusal = await retry.json<{
            code: number;
            message: string;
            reason: string;
            fixUrl: string;
        }>();
        expect(refusal).toMatchObject({ code: 402, reason });
        const link = new URL(refusal.fixUrl);
        expect(link.pathname).toBe(path);
        if (path === "/edit-key")
            expect(link.searchParams.get("id")).toBe(owner.id);
        for (const detail of ownerDetails)
            expect(refusal.message).toContain(detail);
        for (const amount of accountAmounts)
            expect(refusal.message.includes(amount)).toBe(usage);
        expect(e2b.sandboxes[0].state).toBe("paused");
        expect(e2b.portRequests).toHaveLength(0);
        expect(e2b.leases()).toHaveLength(0);
        expect(await getUserBalance(db, owner.userId)).toMatchObject({
            tierBalance,
            packBalance,
        });
        expect(await keyBudget(owner.id)).toBe(budget);
    },
);

test("like E2B's autoResume, any request to a paused sandbox's port resumes it once, paid by the key that created it", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const other = await sandboxKey();
    const autoResume = { enabled: true };
    // As on E2B, it needs auto-pause that keeps memory; and only on E2B.
    for (const body of [
        { autoPause: false },
        { autoPauseMemory: false },
        { templateID: "pollinations-azure" },
    ]) {
        const refused = await createSandbox(owner.key, { autoResume, ...body });
        expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(e2b.sandboxes).toEqual([]);

    const created = await createSandbox(owner.key, {
        autoResume,
        metadata: { app: "web" },
    });
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    // E2B never resumes it unpaid: gen keeps the flag, and who pays, itself.
    expect(e2b.sandboxes[0]).toMatchObject({
        autoResume: undefined,
        autoPause: true,
        metadata: { app: "web", pollinations_auto_resume: owner.id },
    });
    // E2B's SDK `getInfo()` still reports it on.
    expect(
        await (await call(owner.key, `/sandboxes/${sandboxID}`)).json(),
    ).toMatchObject({ lifecycle: { onTimeout: "pause", autoResume: true } });
    const host = `4000-${sandboxID}.pollinations.app`;
    const plain = { headers: { "x-pollinations-secret": "" } };
    e2b.edge.htmlFor502 = true;

    // Running, it is served as before, and a request buys nothing.
    expect(await (await visit(host, "/", plain)).text()).toBe(
        "port 4000 says hi",
    );
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(1));

    // Simultaneous visitors to the paused sandbox resume it once, and each
    // gets its answer, without the wake's traffic token.
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const answers = await Promise.all(
        [1, 2, 3].map(() => visit(host, "/page", plain)),
    );
    for (const answer of answers) {
        expect(await answer.text()).toBe("port 4000 says hi");
    }
    expect(e2b.sandboxes[0].state).toBe("running");
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(2));
    expect(e2b.leases()[1]).toMatchObject({
        requestPath: `/alpha/e2b/sandboxes/${sandboxID}/connect`,
        userId: owner.userId,
        apiKeyId: owner.id,
    });
    expect(e2b.leases()[1].totalPrice).toBeCloseTo(LEASE_300S, 5);
    expect(e2b.portRequests.map((r) => r.trafficToken)).toEqual([
        null,
        null,
        null,
        null,
    ]);

    // A small body is sent again after the resume, and envd's port, which
    // E2B's SDKs use for commands and files, resumes it too.
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const hook = await visit(host, "/hook", {
        method: "POST",
        body: "hi",
        ...plain,
    });
    expect(await hook.text()).toBe("port 4000 says hi");
    expect(e2b.portRequests.at(-1)).toMatchObject({
        method: "POST",
        path: "/hook",
        body: "hi",
    });
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const envd = await visit(`49983-${sandboxID}.pollinations.app`, "/health");
    expect(await envd.text()).toBe("port 49983 says hi");
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(4));
    expect(await questPollen(owner.userId)).toBeCloseTo(10 - 4 * LEASE_300S, 5);
    // E2B's 502 to a HEAD has no body to say why; it resumes the sandbox too.
    await post(owner.key, `/sandboxes/${sandboxID}/pause`);
    const head = await visit(host, "/", { method: "HEAD", ...plain });
    expect(head.status).toBe(200);
    expect(e2b.sandboxes[0].state).toBe("running");
    await vi.waitFor(() => expect(e2b.leases()).toHaveLength(5));

    // Only gen names who pays: a caller's own metadata for it is dropped, and
    // a key of someone else never pays (its connect finds no sandbox of its
    // own), so these stay paused.
    const named = await createSandbox(owner.key, {
        metadata: { pollinations_auto_resume: owner.id },
    });
    const { sandboxID: namedID } = await named.json<{ sandboxID: string }>();
    expect(e2b.sandboxes[1].metadata).not.toHaveProperty(
        "pollinations_auto_resume",
    );
    await post(owner.key, `/sandboxes/${namedID}/pause`);
    e2b.sandboxes.push({
        ...e2b.sandboxes[1],
        sandboxID: "sbxforged",
        metadata: {
            pollinations_user: owner.userId,
            pollinations_auto_resume: other.id,
        },
    });
    for (const id of [namedID, "sbxforged"]) {
        const visitor = await visit(`4000-${id}.pollinations.app`, "/", plain);
        expect(visitor.status, id).not.toBe(200);
        await visitor.body?.cancel();
    }
    expect(e2b.sandboxes.map((s) => s.state)).toEqual([
        "running",
        "paused",
        "paused",
    ]);
    expect(e2b.leases()).toHaveLength(6);
    expect(await questPollen(other.userId)).toBe(10);

    // A killed sandbox wakes nothing, and its hosts then serve nothing.
    await call(owner.key, `/sandboxes/${sandboxID}`, { method: "DELETE" });
    expect((await visit(host, "/", plain)).status).toBe(404);
    expect((await visit(host, "/", plain)).status).toBe(404);
    expect(e2b.leases()).toHaveLength(6);
});

test("an idle timeout is opt-in, needs a kept E2B sandbox, and stays until turned off", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const unkept = await createSandbox(owner.key, { idleTimeout: 900 });
    expect(unkept.status).toBe(400);
    expect(await unkept.json()).toEqual({
        code: 400,
        message: "idleTimeout needs a timeout longer than 600 seconds",
    });
    const short = await createSandbox(owner.key, {
        timeout: 3600,
        idleTimeout: 60,
    });
    expect(short.status).toBe(400);
    expect(e2b.sandboxes).toEqual([]);

    const created = await createSandbox(owner.key, {
        timeout: 3600,
        idleTimeout: 900,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const [keep] = await keeps();
    expect(keep).toMatchObject({ sandboxId: sandboxID, idleTimeout: 900 });
    expect(Date.now() - (keep.activeAt?.getTime() ?? 0)).toBeLessThan(10_000);

    // E2B's SDKs know nothing of it: a later timeout without it keeps it,
    // and 0 turns it off.
    await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 7200,
    });
    expect(await keeps()).toMatchObject([
        { sandboxId: sandboxID, idleTimeout: 900 },
    ]);
    await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 7200,
        idleTimeout: 0,
    });
    expect(await keeps()).toMatchObject([
        { sandboxId: sandboxID, idleTimeout: null },
    ]);
    // It comes with a timeout that keeps the sandbox, so a short connect
    // can't seem to change it.
    const connect = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        idleTimeout: 900,
    });
    expect(connect.status).toBe(400);
    expect(await keeps()).toMatchObject([
        { sandboxId: sandboxID, idleTimeout: null },
    ]);
});

// A kept sandbox of `userId`'s that started an hour ago.
const keptSandbox = (
    sandboxID: string,
    owner: string | { userId: string; id?: string },
    fields: Partial<Sandbox> = {},
): Sandbox => ({
    sandboxID,
    startedAt: inSeconds(-3600),
    endAt: inSeconds(300),
    cpuCount: 2,
    memoryMB: 512,
    state: "running",
    metadata:
        typeof owner === "string"
            ? { pollinations_user: owner }
            : {
                  pollinations_user: owner.userId,
                  ...(owner.id && { pollinations_api_key_id: owner.id }),
              },
    ...fields,
});

const runCron = async () => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
};

test("a keep whose payer cannot pay stays, and the cron resumes the sandbox once it can", async () => {
    const e2b = stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey(0);
    // Its run ends within the next lease, so the cron pauses it to restart.
    e2b.sandboxes.push(
        keptSandbox("due", owner.userId, {
            startedAt: inSeconds(300 - RUN_MS / 1000),
        }),
    );
    await db.insert(sandboxKeep).values({
        sandboxId: "due",
        apiKeyId: owner.id,
        until: new Date(Date.now() + 30 * 86_400_000),
    });

    // Unpaid, the restart's resume is refused, and so is the next try.
    await runCron();
    expect(e2b.sandboxes[0].state).toBe("paused");
    await runCron();
    expect(e2b.sandboxes[0].state).toBe("paused");
    expect(e2b.leases()).toEqual([]);
    expect(await keeps()).toHaveLength(1);

    // The owner tops up: the next run resumes it and pays.
    await db
        .update(user)
        .set({ tierBalance: 10 })
        .where(eq(user.id, owner.userId));
    await runCron();
    expect(e2b.sandboxes[0].state).toBe("running");
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        590_000,
    );
    expect(e2b.leases()).toHaveLength(1);
    expect(await questPollen(owner.userId)).toBeLessThan(10);
    expect(await keeps()).toHaveLength(1);
});

test("the cron pauses a kept sandbox idle past its idle timeout, leaves it paused, and resumes one paused while active", async () => {
    const e2b = stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey();
    // polli in a sandbox uses the sandbox's own key: a request with it is
    // activity, but only for the owner's sandbox.
    const ownKey = await createTestApiKey({
        userId: owner.userId,
        name: "polli-sandbox-agent",
    });
    const strangersKey = await createTestApiKey({
        name: "polli-sandbox-idle",
    });
    await db
        .update(apikey)
        .set({ lastRequest: new Date(Date.now() - 60_000) })
        .where(inArray(apikey.id, [ownKey.id, strangersKey.id]));
    // An idle CPU, unless said otherwise.
    const quiet = { cpuUsedPct: 2 };
    e2b.sandboxes.push(
        keptSandbox("idle", owner, quiet),
        keptSandbox("active", owner, quiet),
        keptSandbox("agent", owner, quiet),
        keptSandbox("busy", owner, { cpuUsedPct: 80 }),
        // Resumed a minute ago, by a wake.
        keptSandbox("woken", owner, {
            ...quiet,
            startedAt: inSeconds(-60),
        }),
        // No metrics yet: a job may run.
        keptSandbox("unmeasured", owner),
        keptSandbox("asleep", owner, {
            state: "paused",
            endAt: inSeconds(-600),
        }),
        // Paused without being idle, as by a failed restart.
        keptSandbox("stalled", owner, {
            state: "paused",
            endAt: inSeconds(-600),
        }),
    );
    const month = new Date(Date.now() + 30 * 86_400_000);
    const longAgo = new Date(Date.now() - 1000_000);
    await db.insert(sandboxKeep).values(
        e2b.sandboxes.map(({ sandboxID }) => ({
            sandboxId: sandboxID,
            apiKeyId: owner.id,
            until: month,
            idleTimeout: 900,
            activeAt: ["active", "stalled"].includes(sandboxID)
                ? new Date(Date.now() - 100_000)
                : longAgo,
        })),
    );

    await runCron();

    const state = Object.fromEntries(
        e2b.sandboxes.map((s) => [s.sandboxID, s.state]),
    );
    expect(state).toEqual({
        idle: "paused",
        active: "running",
        agent: "running",
        busy: "running",
        woken: "running",
        unmeasured: "running",
        asleep: "paused",
        stalled: "running",
    });
    const renewed = e2b.sandboxes.filter(
        (s) => !["idle", "asleep"].includes(s.sandboxID),
    );
    for (const sandbox of renewed) {
        expect(
            Date.parse(sandbox.endAt) - Date.now(),
            sandbox.sandboxID,
        ).toBeGreaterThan(590_000);
    }
    // Pausing ends no keep; a busy CPU is activity from now on.
    const kept = Object.fromEntries(
        (await keeps()).map((keep) => [keep.sandboxId, keep]),
    );
    expect(Object.keys(kept).sort()).toEqual([
        "active",
        "agent",
        "asleep",
        "busy",
        "idle",
        "stalled",
        "unmeasured",
        "woken",
    ]);
    expect(Date.now() - (kept.busy.activeAt?.getTime() ?? 0)).toBeLessThan(
        10_000,
    );
    // Only the renewals cost anything.
    expect(e2b.leases()).toHaveLength(renewed.length);
});

test("a request to a shared port wakes a sandbox paused while idle, and a connect or envd call is activity", async () => {
    const e2b = stubE2b();
    const db = drizzle(env.DB);
    const owner = await sandboxKey();
    e2b.sandboxes.push(
        keptSandbox("dozing", owner, {
            state: "paused",
            endAt: inSeconds(-600),
        }),
        keptSandbox("sshed", owner),
        keptSandbox("scripted", owner),
    );
    const longAgo = new Date(Date.now() - 1000_000);
    await db.insert(sandboxKeep).values(
        ["dozing", "sshed", "scripted"].map((sandboxId) => ({
            sandboxId,
            apiKeyId: owner.id,
            until: new Date(Date.now() + 86_400_000),
            idleTimeout: 900,
            activeAt: longAgo,
        })),
    );
    // Telegram sends a webhook's secret_token in its own header.
    const header = "X-Telegram-Bot-Api-Secret-Token";
    await sharePort(owner.key, "dozing", 8443, { secret: SECRET, header });

    const response = await visit("8443-dozing.pollinations.app", "/telegram", {
        method: "POST",
        body: "{}",
        headers: { "x-pollinations-secret": "", [header]: SECRET },
    });
    expect(await response.text()).toBe("port 8443 says hi");
    // polli ssh renews its lease with a connect.
    expect((await post(owner.key, "/sandboxes/sshed/connect", {})).status).toBe(
        200,
    );
    // E2B's SDKs run commands through envd.
    await visit("49983-scripted.pollinations.app", "/process.Process/Start", {
        method: "POST",
        body: "{}",
        headers: { "x-access-token": "envd" },
    });
    await vi.waitFor(async () => {
        const activeAt = Object.fromEntries(
            (await keeps()).map((keep) => [keep.sandboxId, keep.activeAt]),
        );
        for (const id of ["dozing", "sshed", "scripted"]) {
            expect(
                Date.now() - (activeAt[id]?.getTime() ?? 0),
                id,
            ).toBeLessThan(10_000);
        }
    });

    // The cron keeps all three running.
    await runCron();
    expect(e2b.sandboxes.map((s) => s.state)).toEqual([
        "running",
        "running",
        "running",
    ]);
    expect(Date.parse(e2b.sandboxes[0].endAt) - Date.now()).toBeGreaterThan(
        590_000,
    );
});

test("failed or public envd requests do not keep an idle sandbox awake", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    const longAgo = new Date(Math.floor((Date.now() - 1000_000) / 1000) * 1000);
    const requests = [
        {
            id: "envdpaused",
            path: "/process.Process/Start",
            method: "POST",
            token: "envd",
            paused: true,
        },
        {
            id: "envdunsigned",
            path: "/process.Process/Start",
            method: "POST",
            token: "",
        },
        { id: "envdhealth", path: "/health", method: "GET", token: "garbage" },
        {
            id: "envdencodedhealth",
            path: "/%68ealth",
            method: "GET",
            token: "garbage",
        },
        {
            id: "envdoptions",
            path: "/process.Process/Start",
            method: "OPTIONS",
            token: "envd",
        },
        { id: "envdinit", path: "/init", method: "POST", token: "envd" },
    ];
    for (const { id, paused } of requests) {
        e2b.sandboxes.push(
            keptSandbox(id, owner, {
                state: paused ? "paused" : "running",
                ...(paused && { endAt: inSeconds(-600) }),
                cpuUsedPct: 2,
            }),
        );
    }
    await drizzle(env.DB)
        .insert(sandboxKeep)
        .values(
            requests.map(({ id }) => ({
                sandboxId: id,
                apiKeyId: owner.id,
                until: new Date(Date.now() + 86_400_000),
                idleTimeout: 900,
                activeAt: longAgo,
            })),
        );
    for (const { id, path, method, token, paused } of requests) {
        const response = await visit(`49983-${id}.pollinations.app`, path, {
            method,
            headers: { "x-access-token": token },
        });
        expect(response.status).toBe(paused ? 502 : 200);
    }
    await runCron();
    expect(
        (await keeps()).every(
            (keep) => keep.activeAt?.getTime() === longAgo.getTime(),
        ),
    ).toBe(true);
    expect(e2b.sandboxes.every((sandbox) => sandbox.state === "paused")).toBe(
        true,
    );
    expect(e2b.leases()).toEqual([]);
});

test("provider-accepted signed file requests count as envd activity without a token header", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    e2b.sandboxes.push(keptSandbox("signedfiles", owner));
    const longAgo = new Date(Date.now() - 1000_000);
    await drizzle(env.DB)
        .insert(sandboxKeep)
        .values({
            sandboxId: "signedfiles",
            apiKeyId: owner.id,
            until: new Date(Date.now() + 86_400_000),
            idleTimeout: 900,
            activeAt: longAgo,
        });
    const body = new FormData();
    body.append("file", new File(["hello"], "hello.txt"));
    const response = await visit(
        "49983-signedfiles.pollinations.app",
        "/files?signature=provider-accepted",
        {
            method: "POST",
            body,
        },
    );
    expect(response.status).toBe(200);
    await vi.waitFor(async () =>
        expect((await keeps())[0].activeAt?.getTime()).toBeGreaterThan(
            longAgo.getTime(),
        ),
    );
});

test("failed activity writes do not hide paid connect or port responses and are retried", async () => {
    const e2b = stubE2b();
    const owner = await sandboxKey();
    let failActivity = true;
    let activityWrites = 0;
    const DB = {
        prepare: (sql: string) => {
            if (sql.startsWith('update "sandbox_keep" set "active_at"')) {
                activityWrites++;
                if (failActivity)
                    throw new Error("D1_ERROR: Activity write failed.");
            }
            return env.DB.prepare(sql);
        },
        batch: env.DB.batch.bind(env.DB),
    } as D1Database;
    for (const mode of ["connect", "port"]) {
        const id = `activity${mode}`;
        const longAgo = new Date(
            Math.floor((Date.now() - 1000_000) / 1000) * 1000,
        );
        e2b.sandboxes.push(
            keptSandbox(id, owner, {
                state: "paused",
                endAt: inSeconds(-600),
            }),
        );
        await drizzle(env.DB)
            .insert(sandboxKeep)
            .values({
                sandboxId: id,
                apiKeyId: owner.id,
                until: new Date(Date.now() + 86_400_000),
                idleTimeout: 900,
                activeAt: longAgo,
            });
        if (mode === "port") await sharePort(owner.key, id, 8080);
        const request = () =>
            mode === "connect"
                ? new Request(
                      `https://gen.pollinations.ai/alpha/e2b/sandboxes/${id}/connect`,
                      {
                          method: "POST",
                          headers: {
                              "x-api-key": owner.key,
                              "content-type": "application/json",
                          },
                          body: "{}",
                      },
                  )
                : new Request(`https://8080-${id}.pollinations.app`, {
                      headers: { "x-pollinations-secret": SECRET },
                  });
        const fetchWithActivityFailure = async () => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(request(), { ...env, DB }, ctx);
            await waitOnExecutionContext(ctx);
            return response;
        };
        failActivity = true;
        const before = activityWrites;
        const response = await fetchWithActivityFailure();
        expect(response.status).toBe(mode === "connect" ? 201 : 200);
        if (mode === "port")
            expect(await response.text()).toBe("port 8080 says hi");
        expect(activityWrites).toBe(before + 1);
        expect(
            (await keeps())
                .find((keep) => keep.sandboxId === id)
                ?.activeAt?.getTime(),
        ).toBe(longAgo.getTime());

        failActivity = false;
        expect((await fetchWithActivityFailure()).status).toBe(200);
        expect(activityWrites).toBe(before + 2);
        expect(
            (await keeps())
                .find((keep) => keep.sandboxId === id)
                ?.activeAt?.getTime(),
        ).toBeGreaterThan(longAgo.getTime());
    }
});

test("the envd proxy serves only sandboxes gen made", async () => {
    stubE2b();
    const { key } = await sandboxKey();
    const envdHealth = (sandboxID: string) =>
        SELF.fetch("https://gen.pollinations.ai/alpha/e2b/sandbox/health", {
            headers: {
                "e2b-sandbox-id": sandboxID,
                "e2b-sandbox-port": "49983",
            },
        });

    // An id gen never issued is refused before any upstream request, so gen
    // is not an open relay to other teams' E2B sandboxes.
    expect((await envdHealth("stranger1")).status).toBe(404);

    // A sandbox gen made still reaches envd, as the SDKs need.
    const created = await createSandbox(key);
    const { sandboxID } = (await created.json()) as { sandboxID: string };
    const own = await envdHealth(sandboxID);
    expect(own.status).toBe(200);
    expect(await own.text()).toBe("envd says hi");
});
