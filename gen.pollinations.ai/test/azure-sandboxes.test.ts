import {
    createExecutionContext,
    createScheduledController,
    env,
    runDurableObjectAlarm,
    runInDurableObject,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { apikey } from "@shared/db/better-auth.ts";
import { azureSandbox, sandboxKeep, sandboxPort } from "@shared/db/sandbox.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, vi } from "vitest";
import worker from "../src/index.ts";

const GROUP =
    "https://management.eastus.azuredevcompute.io/subscriptions/s/resourceGroups/r/sandboxGroups/g";
// Azure is off in the test environment unless a test turns it on.
const azureEnv = {
    ...env,
    AZURE_SANDBOX_CLIENT_SECRET: "not-a-secret-workers-test-only",
    AZURE_SANDBOX_CLIENT_ID: "client",
    AZURE_SANDBOX_TENANT_ID: "tenant",
    AZURE_SANDBOX_GROUP_URL: GROUP,
    AZURE_SANDBOX_IMAGE: "image",
};
// A second of the 2 vCPU, 2 GiB template: what Azure charges us, and the 25%
// of it the caller pays.
const COST_SECOND = 2 * 0.000024 + 2 * 0.000003;
const PRICE_SECOND = COST_SECOND * 0.25;
const INGRESS_TOKEN = `e30.${btoa(JSON.stringify({ oid: "gen", tid: "tenant" }))}.test`;

type Box = {
    id: string;
    state: string;
    createdAt: string;
    labels: Record<string, string>;
    resources?: unknown;
    environment?: Record<string, string>;
    lifecycle?: unknown;
    ports?: { port: number }[];
    cmd?: string[];
    sourcesRef?: unknown;
};

// A tiny in-memory Azure sandbox group, with Entra's login, envd in each box,
// an empty E2B team and Tinybird. Everything else goes to the real fetch.
function stubAzure() {
    const boxes: Box[] = [];
    const events: Record<string, unknown>[] = [];
    const envd: { url: string; headers: Headers }[] = [];
    const appRequests: Request[] = [];
    const discordPayloads: unknown[] = [];
    let resumes = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === new URL(env.TINYBIRD_INGEST_URL).origin) {
            events.push(JSON.parse(await request.text()));
            return new Response(null, { status: 202 });
        }
        if (url.hostname === "login.microsoftonline.com") {
            const form = new URLSearchParams(await request.text());
            expect(url.pathname).toBe("/tenant/oauth2/v2.0/token");
            if (form.get("scope") === "https://auth.adcproxy.io/.default") {
                return Response.json({
                    access_token: INGRESS_TOKEN,
                    expires_in: 3600,
                });
            }
            expect(form.get("scope")).toBe(
                "https://dynamicsessions.io/.default",
            );
            return Response.json({ access_token: "azure", expires_in: 3600 });
        }
        const appBox = boxes.find(
            ({ id }) =>
                url.hostname === `${id}--8080.eastus.adcproxy.io` ||
                url.hostname === `${id}--8081.eastus.adcproxy.io`,
        );
        if (appBox) {
            expect(appBox.state).toBe("Running");
            expect(request.headers.get("authorization")).toBe(
                `Bearer ${INGRESS_TOKEN}`,
            );
            appRequests.push(request);
            if (request.method === "POST") {
                discordPayloads.push(await request.json());
            }
            return new Response("sandbox app");
        }
        if (
            url.hostname.endsWith(".eastus.adcproxy.io") ||
            url.hostname === "sandbox.e2b.app"
        ) {
            envd.push({ url: request.url, headers: request.headers });
            return url.pathname === "/files"
                ? Response.json([{ type: "file" }])
                : new Response(null, { status: 204 });
        }
        // abc123 is an E2B sandbox gen made.
        if (url.origin === "https://api.e2b.app") {
            return Response.json(
                url.pathname === "/sandboxes/abc123"
                    ? { metadata: { pollinations_user: "someone" } }
                    : [],
            );
        }
        if (!request.url.startsWith(GROUP)) return realFetch(input, init);
        expect(request.headers.get("authorization")).toBe("Bearer azure");
        expect(url.searchParams.get("api-version")).toBe("2026-02-01-preview");
        const path = url.pathname.slice(new URL(GROUP).pathname.length);
        if (path === "/sandboxes" && request.method === "PUT") {
            const box: Box = {
                ...(await request.json<Omit<Box, "id">>()),
                id: crypto.randomUUID(),
                state: "Running",
                createdAt: new Date().toISOString(),
            };
            boxes.push(box);
            return Response.json(box);
        }
        if (path === "/sandboxes") {
            const [key, value] =
                url.searchParams.get("labels")?.split("=") ?? [];
            return Response.json(
                boxes.filter((box) => !key || box.labels[key] === value),
            );
        }
        const [, id, action = ""] =
            path.match(/^\/sandboxes\/([^/]+)(?:\/(.+))?$/) ?? [];
        const box = boxes.find((found) => found.id === id);
        if (!box) return Response.json({ error: "not found" }, { status: 404 });
        const call = `${request.method} ${action}`;
        if (call === "GET ") return Response.json(box);
        if (call === "GET ports" || call === "POST ports/add") {
            if (box.state !== "Running")
                return new Response(null, { status: 409 });
            if (call === "GET ports")
                return Response.json({ ports: box.ports });
            const port = await request.json<{ port: number }>();
            box.ports = [...(box.ports ?? []), port];
            return Response.json({ ports: box.ports });
        }
        if (call === "POST lifecycle") {
            box.lifecycle = await request.json();
            return Response.json(box.lifecycle);
        }
        if (call === "DELETE ") {
            boxes.splice(boxes.indexOf(box), 1);
            return new Response(null, { status: 202 });
        }
        if (call === "POST stop") box.state = "Stopped";
        else if (call === "POST resume") {
            resumes++;
            box.state = "Running";
        } else return new Response("unexpected", { status: 500 });
        return new Response(null, { status: 202 });
    });
    return {
        boxes,
        envd,
        appRequests,
        discordPayloads,
        resumes: () => resumes,
        leases: () => events.filter((e) => e.eventType === "sandbox.lease"),
    };
}

const fetchGen = async (
    key: string,
    path: string,
    init: RequestInit = {},
    bindings: typeof env = azureEnv,
) => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai/alpha/e2b${path}`, {
            ...init,
            headers: {
                "x-api-key": key,
                "content-type": "application/json",
                ...init.headers,
            },
        }),
        bindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
};

const post = (key: string, path: string, body: unknown) =>
    fetchGen(key, path, { method: "POST", body: JSON.stringify(body) });

const sandboxKey = () =>
    createTestApiKey({
        accountPermissions: ["machines", "keys"],
        user: { tierBalance: 10 },
    });

const rows = () => drizzle(env.DB).select().from(azureSandbox);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

test("Azure Auto uses native suspend and bills only when the owner wakes it", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 3600,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const [box] = azure.boxes;
    expect(box.lifecycle).toEqual({ autoSuspendPolicy: { enabled: false } });
    expect(box.ports).toMatchObject([
        { port: 49983, activationMode: "Manual" },
        { port: 8022, activationMode: "Manual" },
    ]);
    expect(
        (
            await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
                timeout: 3600,
                idleTimeout: 600,
            })
        ).status,
    ).toBe(200);
    expect(box.lifecycle).toEqual({
        autoSuspendPolicy: { enabled: true, interval: 600, mode: "Memory" },
    });

    box.state = "Stopped";
    const ctx = createExecutionContext();
    await worker.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        azureEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(box.state).toBe("Stopped");
    expect(azure.leases()).toHaveLength(1);
    const read = () => fetchGen(owner.key, `/sandboxes/${sandboxID}`);
    expect(await (await read()).json()).toMatchObject({
        state: "paused",
        idleTimeout: 600,
    });

    const resume = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        timeout: 600,
    });
    expect(resume.status).toBe(201);
    expect(box.state).toBe("Running");
    expect(azure.leases()).toHaveLength(2);
    expect(azure.leases()[1].totalPrice).toBeGreaterThan(0);
    const db = drizzle(env.DB);
    const [keep] = await db.select().from(sandboxKeep);
    const disabled = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        timeout: 600,
        idleTimeout: 0,
    });
    expect(disabled.status).toBe(200);
    expect(box.lifecycle).toEqual({ autoSuspendPolicy: { enabled: false } });
    expect(await db.select().from(sandboxKeep)).toEqual([
        { ...keep, idleTimeout: null },
    ]);
    expect(
        (
            await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
                timeout: 600,
                idleTimeout: 0,
            })
        ).status,
    ).toBe(204);
    expect(box.lifecycle).toEqual({ autoSuspendPolicy: { enabled: false } });
    expect(await (await read()).json()).not.toHaveProperty("idleTimeout");
});

test("resuming paused Azure Auto as Fixed for 10 minutes ends the keep", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 2 ** 31 - 1,
        idleTimeout: 600,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const [box] = azure.boxes;
    box.state = "Stopped";

    const fixed = await post(owner.key, `/sandboxes/${sandboxID}/connect`, {
        timeout: 600,
        idleTimeout: 0,
    });
    expect(fixed.status).toBe(201);
    expect(box.state).toBe("Running");
    expect(box.lifecycle).toEqual({ autoSuspendPolicy: { enabled: false } });
    const db = drizzle(env.DB);
    expect(await db.select().from(sandboxKeep)).toEqual([]);
    expect(azure.leases()).toHaveLength(2);

    await db
        .update(azureSandbox)
        .set({ endAt: new Date(Date.now() - 1000) })
        .where(eq(azureSandbox.sandboxId, sandboxID));
    const ctx = createExecutionContext();
    await worker.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        azureEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(box.state).toBe("Stopped");
    expect(azure.leases()).toHaveLength(2);
});

test("an Azure timeout keeps the lease end it was billed for", async () => {
    stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 400,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const leaseEnd = async () =>
        (
            await drizzle(env.DB)
                .select({ endAt: azureSandbox.endAt })
                .from(azureSandbox)
                .where(eq(azureSandbox.sandboxId, sandboxID))
                .get()
        )?.endAt.getTime() ?? Number.NaN;
    const balance = async () =>
        (await getUserBalance(drizzle(env.DB), owner.userId)).tierBalance;
    const before = await leaseEnd();
    const balanceBefore = await balance();

    // A cron run passing between billing and the stored lease must not add
    // a free 5 minutes. Only the lease end is computed from Date.now(); both
    // leases stay under the 10 minutes that would start a keep.
    const now = Date.now;
    const later = vi
        .spyOn(Date, "now")
        .mockImplementation(() => now() + 300_000);
    const extended = await post(owner.key, `/sandboxes/${sandboxID}/timeout`, {
        timeout: 600,
    });
    later.mockRestore();
    expect(extended.status).toBe(204);

    // The account paid for exactly the seconds the lease was extended by.
    const paid = balanceBefore - (await balance());
    expect((((await leaseEnd()) - before) / 1000) * PRICE_SECOND).toBeCloseTo(
        paid,
        5,
    );
});

test("Azure shared ports serve paid requests, serialize cold wakes, and refuse a revoked payer", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 3600,
        idleTimeout: 600,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const secret = "azure-test-port-secret";
    const shared = await fetchGen(
        owner.key,
        `/sandboxes/${sandboxID}/ports/8080`,
        {
            method: "PUT",
            body: JSON.stringify({ secret }),
        },
    );
    expect(shared.status).toBe(200);
    expect(azure.boxes[0].ports).toContainEqual({
        port: 8080,
        activationMode: "Manual",
        auth: {
            entraId: {
                enabled: true,
                tenantIds: ["tenant"],
                objectIds: ["gen"],
            },
        },
    });
    const { url } = await shared.json<{ url: string }>();
    const call = async (authorized = true) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(url, {
                headers: {
                    authorization: "Bearer caller",
                    ...(authorized && { "x-pollinations-secret": secret }),
                },
            }),
            azureEnv,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };

    const wake = env.AZURE_PORT_WAKE.getByName(sandboxID);
    await runInDurableObject(wake, (instance) => {
        Object.assign(instance, { env: azureEnv });
    });
    expect((await call()).status).toBe(200);
    expect(azure.leases()).toHaveLength(1);

    // The running sandbox suspended before the current paid lease expired.
    azure.boxes[0].state = "Stopped";
    expect((await call(false)).status).toBe(403);
    const shareWhileStopped = await fetchGen(
        owner.key,
        `/sandboxes/${sandboxID}/ports/8081`,
        {
            method: "PUT",
            body: JSON.stringify({ secret }),
        },
    );
    expect(shareWhileStopped.status).toBe(409);
    expect(azure.resumes()).toBe(0);
    const responses = await Promise.all([call(), call()]);
    expect(
        await Promise.all(responses.map((response) => response.text())),
    ).toEqual(["sandbox app", "sandbox app"]);
    expect(azure.resumes()).toBe(1);
    expect(azure.leases()).toHaveLength(2);

    const db = drizzle(env.DB);
    await db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, owner.id));
    expect((await call()).status).toBe(404);
    expect(azure.appRequests).toHaveLength(3);
    expect(await db.select().from(sandboxPort)).toEqual([]);
    expect(azure.leases()).toHaveLength(2);
});

test("an Azure port wake retries D1's queue refusal", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 3600,
        idleTimeout: 600,
    });
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const secret = "azure-test-port-secret";
    const shared = await fetchGen(
        owner.key,
        `/sandboxes/${sandboxID}/ports/8080`,
        { method: "PUT", body: JSON.stringify({ secret }) },
    );
    const { url } = await shared.json<{ url: string }>();

    // The Durable Object's own binding, which no request has wrapped yet:
    // D1 refuses its first call from the queue, as in production, and runs
    // the same statement once the queue clears.
    let refused = 0;
    const real = new WeakMap<object, D1PreparedStatement>();
    const once =
        <T>(run: () => Promise<T>) =>
        (): Promise<T> => {
            if (refused > 0) return run();
            refused++;
            return Promise.reject(
                new Error(
                    "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
                ),
            );
        };
    const refusingOnce = (stmt: D1PreparedStatement): object => {
        const wrapped = {
            bind: (...values: unknown[]) => refusingOnce(stmt.bind(...values)),
            first: (column?: string) =>
                once(() => (column ? stmt.first(column) : stmt.first()))(),
            all: once(() => stmt.all()),
            run: once(() => stmt.run()),
            raw: (options?: { columnNames?: false }) =>
                once(() => stmt.raw(options))(),
        };
        real.set(wrapped, stmt);
        return wrapped;
    };
    const DB = {
        prepare: (sql: string) => refusingOnce(env.DB.prepare(sql)),
        batch: (list: object[]) =>
            env.DB.batch(list.map((s) => real.get(s) ?? s) as never),
    } as unknown as CloudflareBindings["DB"];
    const wake = env.AZURE_PORT_WAKE.getByName(sandboxID);
    await runInDurableObject(wake, (instance) => {
        Object.assign(instance, { env: { ...azureEnv, DB } });
    });
    vi.spyOn(Math, "random").mockReturnValue(0);

    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(url, {
            headers: {
                authorization: "Bearer caller",
                "x-pollinations-secret": secret,
            },
        }),
        azureEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(refused).toBe(1);
    expect(response.status).toBe(200);
    expect(azure.leases()).toHaveLength(1);
});

test("signed Discord slash commands acknowledge while stopped and buy one Azure wake", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 3600,
        idleTimeout: 600,
    });
    expect(created.status).toBe(201);
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const keys = await crypto.subtle.generateKey("Ed25519", true, [
        "sign",
        "verify",
    ]);
    const hex = (bytes: ArrayBuffer) =>
        Array.from(new Uint8Array(bytes), (value) =>
            value.toString(16).padStart(2, "0"),
        ).join("");
    const discordPublicKey = hex(
        await crypto.subtle.exportKey("raw", keys.publicKey),
    );
    const urls = await Promise.all(
        [8080, 8081].map(async (port) => {
            const shared = await fetchGen(
                owner.key,
                `/sandboxes/${sandboxID}/ports/${port}`,
                {
                    method: "PUT",
                    body: JSON.stringify({ discordPublicKey }),
                },
            );
            expect(shared.status).toBe(200);
            return (await shared.json<{ url: string }>()).url;
        }),
    );
    const wake = env.AZURE_PORT_WAKE.getByName(sandboxID);
    await runInDurableObject(wake, (instance) => {
        Object.assign(instance, { env: azureEnv });
    });
    const call = async (url: string, payload: unknown, forged = false) => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify(payload);
        const signature = await crypto.subtle.sign(
            "Ed25519",
            keys.privateKey,
            new TextEncoder().encode(timestamp + body),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(url, {
                method: "POST",
                body: forged ? `${body} ` : body,
                headers: {
                    "x-signature-timestamp": timestamp,
                    "x-signature-ed25519": hex(signature),
                },
            }),
            azureEnv,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };

    azure.boxes[0].state = "Stopped";
    expect((await call(urls[0], { type: 1 }, true)).status).toBe(401);
    expect(await (await call(urls[0], { type: 1 })).json()).toEqual({
        type: 1,
    });
    expect(azure.boxes[0].state).toBe("Stopped");
    expect(azure.resumes()).toBe(0);
    expect(azure.leases()).toHaveLength(1);
    const commands = ["catgpt", "opposite"].map((name, index) => ({
        type: 2,
        id: `98765432100000000${index}`,
        application_id: "123456789000000000",
        token: "synthetic-test-interaction",
        data: { name, options: [{ name: "prompt", value: "hello" }] },
    }));
    expect(
        await Promise.all(
            commands.map(async (command, index) =>
                (await call(urls[index], command)).json(),
            ),
        ),
    ).toEqual([{ type: 5 }, { type: 5 }]);
    expect(await runDurableObjectAlarm(wake)).toBe(true);
    expect(azure.resumes()).toBe(1);
    expect(azure.leases()).toHaveLength(2);
    expect(azure.discordPayloads).toHaveLength(2);
    expect(azure.discordPayloads).toEqual(expect.arrayContaining(commands));

    // Discord can retry after the first delivery has already finished.
    expect(await (await call(urls[0], commands[0])).json()).toEqual({
        type: 5,
    });
    await runDurableObjectAlarm(wake);
    expect(azure.discordPayloads).toHaveLength(2);
    expect(azure.leases()).toHaveLength(2);
});

test("an Azure template runs on Azure behind E2B's API, paid at 25% of Azure's rates", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const other = await sandboxKey();

    expect(
        (
            await post(owner.key, "/v2/sandboxes", {
                templateID: "pollinations-azure",
                timeout: -60,
            })
        ).status,
    ).toBe(400);
    expect(azure.boxes).toEqual([]);

    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 300,
        metadata: { app: "demo", pollinations_user: other.userId },
        envVars: { GREETING: "hi" },
    });
    expect(created.status).toBe(201);
    const sandbox = await created.json<{
        sandboxID: string;
        envdAccessToken: string;
        domain: string;
    }>();
    // E2B's SDKs reach it through gen, like E2B's sandboxes.
    expect(sandbox.domain).toBe("pollinations.app");
    const [box] = azure.boxes;
    expect(box).toMatchObject({
        id: sandbox.sandboxID,
        sourcesRef: { diskImage: { id: "image" } },
        resources: { cpu: "2000m", memory: "2048Mi" },
        labels: { pollinations_user: owner.userId },
        // envd gets a token of its own, which Azure never shows again.
        environment: {
            POLLI_ENVD_INIT: JSON.stringify({
                accessToken: sandbox.envdAccessToken,
                defaultUser: "user",
                envVars: { GREETING: "hi" },
            }),
        },
        lifecycle: { autoSuspendPolicy: { enabled: false } },
        cmd: ["/usr/local/bin/polli-box"],
    });
    expect(sandbox.envdAccessToken).toMatch(/^[0-9a-f]{64}$/);

    // The lease runs on to the cron's next run, which stops the box, and the
    // caller pays for all of it.
    const [row] = await rows();
    const seconds = (row.endAt.getTime() - row.startedAt.getTime()) / 1000;
    expect(row.endAt.getTime() % 300_000).toBe(0);
    expect(seconds).toBeGreaterThanOrEqual(300);
    expect(seconds).toBeLessThan(600);
    expect(azure.leases()).toHaveLength(1);
    expect(azure.leases()[0]).toMatchObject({
        userId: owner.userId,
        modelProviderUsed: "azure",
    });
    // Charges round to the 1e-8 ledger unit, so allow one rounding step.
    expect(azure.leases()[0].totalCost).toBeCloseTo(seconds * COST_SECOND, 7);
    expect(azure.leases()[0].totalPrice).toBeCloseTo(seconds * PRICE_SECOND, 7);
    expect(
        (await getUserBalance(drizzle(env.DB), owner.userId)).tierBalance,
    ).toBeCloseTo(10 - seconds * PRICE_SECOND, 7);
    // The template's listed rates are the ones it was charged.
    const pricing = await (await fetchGen("", "/pricing")).json<{
        templates: Record<string, { vcpuSecond: number; gibSecond: number }>;
    }>();
    const rates = pricing.templates["pollinations-azure"];
    expect(azure.leases()[0].totalPrice).toBeCloseTo(
        seconds * (2 * rates.vcpuSecond + 2 * rates.gibSecond),
        7,
    );

    // It comes logged in, through envd at Azure's port URL.
    const login = azure.envd.find((call) =>
        call.url.startsWith(
            `https://${sandbox.sandboxID}--49983.eastus.adcproxy.io/files?`,
        ),
    );
    expect(login?.headers.get("x-access-token")).toBe(sandbox.envdAccessToken);

    const listed = await fetchGen(owner.key, "/v2/sandboxes");
    expect(await listed.json()).toMatchObject([
        {
            sandboxID: sandbox.sandboxID,
            templateID: "pollinations-azure",
            cpuCount: 2,
            memoryMB: 2048,
            state: "running",
            metadata: { app: "demo", pollinations_user: owner.userId },
        },
    ]);
    expect(await (await fetchGen(other.key, "/v2/sandboxes")).json()).toEqual(
        [],
    );
    const path = `/sandboxes/${sandbox.sandboxID}`;
    expect((await fetchGen(other.key, path)).status).toBe(404);

    expect((await fetchGen(owner.key, path, { method: "DELETE" })).status).toBe(
        204,
    );
    expect(azure.boxes).toEqual([]);
    expect(await rows()).toEqual([]);
});

test("pause stops the box, connect resumes it, and the cron stops boxes whose lease ended", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const create = async (timeout: number) => {
        const response = await post(owner.key, "/v2/sandboxes", {
            templateID: "pollinations-azure",
            timeout,
            metadata: {},
        });
        return (await response.json<{ sandboxID: string }>()).sandboxID;
    };
    const state = (id: string) =>
        azure.boxes.find((box) => box.id === id)?.state;

    const paused = await create(300);
    expect(
        (await post(owner.key, `/sandboxes/${paused}/pause`, {})).status,
    ).toBe(204);
    expect(state(paused)).toBe("Stopped");
    expect(
        (await post(owner.key, `/sandboxes/${paused}/pause`, {})).status,
    ).toBe(409);
    // A paused sandbox has no lease to extend.
    expect(
        (await post(owner.key, `/sandboxes/${paused}/timeout`, { timeout: 60 }))
            .status,
    ).toBe(404);
    const resumed = await post(owner.key, `/v2/sandboxes/${paused}/connect`, {
        timeout: 300,
    });
    expect(resumed.status).toBe(201);
    expect(state(paused)).toBe("Running");
    // The resume paid a new lease.
    expect(azure.leases()).toHaveLength(2);

    // A lease that ran out, a kept sandbox the keeper renews, a box gen never
    // recorded, one being created right now, and an image builder's box.
    const expired = await create(300);
    const kept = await create(3600);
    const db = drizzle(env.DB);
    await db
        .update(azureSandbox)
        .set({ endAt: new Date(Date.now() - 1000) })
        .where(eq(azureSandbox.sandboxId, expired));
    expect(await db.select().from(sandboxKeep)).toMatchObject([
        { sandboxId: kept },
    ]);
    const ago = new Date(Date.now() - 120_000).toISOString();
    azure.boxes.push(
        {
            id: crypto.randomUUID(),
            state: "Running",
            createdAt: ago,
            labels: { pollinations_user: owner.userId },
        },
        {
            id: crypto.randomUUID(),
            state: "Running",
            createdAt: new Date().toISOString(),
            labels: { pollinations_user: owner.userId },
        },
        {
            id: crypto.randomUUID(),
            state: "Running",
            createdAt: ago,
            labels: { pollinations_role: "image-builder" },
        },
    );

    const ctx = createExecutionContext();
    await worker.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        azureEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(azure.boxes.map((box) => box.state)).toEqual([
        "Running",
        "Stopped",
        "Running",
        "Stopped",
        "Running",
        "Running",
    ]);
    const row = await db
        .select()
        .from(azureSandbox)
        .where(eq(azureSandbox.sandboxId, kept))
        .get();
    expect(row?.endAt.getTime()).toBeGreaterThan(Date.now() + 590_000);
    expect(Number(await env.KV.get("heartbeat:sandbox-keeper"))).toBeCloseTo(
        Date.now(),
        -4,
    );
});

test("a failing keeper still stops expired boxes and skips the heartbeat", async () => {
    const azure = stubAzure();
    await env.KV.delete("heartbeat:sandbox-keeper");
    azure.boxes.push({
        id: crypto.randomUUID(),
        state: "Running",
        createdAt: new Date(Date.now() - 120_000).toISOString(),
        labels: { pollinations_user: "owner" },
    });
    // D1 refuses the keeper's first statement only.
    const DB = {
        prepare: (sql: string) => {
            if (sql.startsWith('delete from "sandbox_keep"')) {
                throw new Error("D1_ERROR: overloaded");
            }
            return env.DB.prepare(sql);
        },
        batch: env.DB.batch.bind(env.DB),
    } as unknown as CloudflareBindings["DB"];

    const ctx = createExecutionContext();
    await expect(
        worker.scheduled(
            createScheduledController({ cron: "*/5 * * * *" }),
            { ...azureEnv, DB },
            ctx,
        ),
    ).rejects.toThrow("overloaded");
    await waitOnExecutionContext(ctx);

    expect(azure.boxes.map((box) => box.state)).toEqual(["Stopped"]);
    expect(await env.KV.get("heartbeat:sandbox-keeper")).toBeNull();
});

test("a box Azure won't stop leaves the other stops and the heartbeat", async () => {
    const azure = stubAzure();
    await env.KV.delete("heartbeat:sandbox-keeper");
    const createdAt = new Date(Date.now() - 120_000).toISOString();
    const [stuck, other] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const id of [stuck, other]) {
        azure.boxes.push({
            id,
            state: "Running",
            createdAt,
            labels: { pollinations_user: "owner" },
        });
    }
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) =>
        new Request(input, init).url.includes(`/sandboxes/${stuck}/stop`)
            ? Promise.resolve(new Response("busy", { status: 409 }))
            : stubbed(input, init),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const ctx = createExecutionContext();
    await worker.scheduled(
        createScheduledController({ cron: "*/5 * * * *" }),
        azureEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(azure.boxes.map((box) => box.state)).toEqual(["Running", "Stopped"]);
    expect(logged).toHaveBeenCalledWith(
        `Stopping Azure sandbox ${stuck} failed`,
        expect.objectContaining({ message: "Azure returned 409: busy" }),
    );
    expect(Number(await env.KV.get("heartbeat:sandbox-keeper"))).toBeCloseTo(
        Date.now(),
        -4,
    );
});

test("Azure templates refuse to start until Azure is configured", async () => {
    stubAzure();
    const owner = await sandboxKey();
    const response = await fetchGen(
        owner.key,
        "/v2/sandboxes",
        {
            method: "POST",
            body: JSON.stringify({ templateID: "pollinations-azure" }),
        },
        env,
    );
    expect(response.status).toBe(503);
    expect((await fetchGen(owner.key, "/v2/sandboxes", {}, env)).status).toBe(
        200,
    );
    const envdCall = await fetchGen(
        "",
        "/sandbox/health",
        {
            headers: {
                "e2b-sandbox-id": crypto.randomUUID(),
                "e2b-sandbox-port": "49983",
            },
        },
        env,
    );
    expect(envdCall.status).toBe(404);
});

test("E2B's SDKs reach envd and ports in either provider's sandboxes through gen", async () => {
    const azure = stubAzure();
    const owner = await sandboxKey();
    const created = await post(owner.key, "/v2/sandboxes", {
        templateID: "pollinations-azure",
        timeout: 300,
        metadata: {},
    });
    const { sandboxID } = await created.json<{ sandboxID: string }>();
    const id = crypto.randomUUID();
    const envdCall = (sandbox: string, port: string) =>
        fetchGen("", "/sandbox/files?path=/x", {
            headers: {
                "e2b-sandbox-id": sandbox,
                "e2b-sandbox-port": port,
                "x-access-token": "token",
            },
        });

    const response = await envdCall(sandboxID, "49983");
    expect(await response.json()).toEqual([{ type: "file" }]);
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(azure.envd.at(-1)?.url).toBe(
        `https://${sandboxID}--49983.eastus.adcproxy.io/files?path=/x`,
    );
    expect(azure.envd.at(-1)?.headers.get("x-access-token")).toBe("token");

    // E2B routes by the same headers.
    expect((await envdCall("abc123", "49983")).status).toBe(200);
    expect(azure.envd.at(-1)?.url).toBe(
        "https://sandbox.e2b.app/files?path=/x",
    );
    expect(azure.envd.at(-1)?.headers.get("e2b-sandbox-id")).toBe("abc123");

    // Only envd's port, of sandboxes gen made: neither another box in gen's
    // Azure group nor another E2B team's sandbox is relayed.
    expect((await envdCall(sandboxID, "8022")).status).toBe(400);
    expect((await envdCall("../x", "49983")).status).toBe(404);
    const relayed = azure.envd.length;
    expect((await envdCall(id, "49983")).status).toBe(404);
    expect((await envdCall("stranger1", "49983")).status).toBe(404);
    expect(azure.envd).toHaveLength(relayed);

    // At the hosts the returned domain names, envd and ports alike, for
    // gen's sandboxes only.
    const visit = async (host: string) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://${host}/files?path=/x`),
            azureEnv,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };
    for (const port of [49983, 8022]) {
        await visit(`${port}-${sandboxID}.pollinations.app`);
        expect(azure.envd.at(-1)?.url).toBe(
            `https://${sandboxID}--${port}.eastus.adcproxy.io/files?path=/x`,
        );
    }
    expect((await visit(`8022-${id}.pollinations.app`)).status).toBe(404);
});

test("staging public IDs reach Azure control and both providers' envd without changing stored IDs", async () => {
    const azure = stubAzure();
    const email = "azure-staging-owner@test.local";
    const owner = await createTestApiKey({
        accountPermissions: ["machines", "keys"],
        user: { tierBalance: 10, email },
    });
    const staging = {
        ...azureEnv,
        ENVIRONMENT: "staging" as const,
        STAGING_ALLOWED_EMAILS: email,
    };
    const created = await fetchGen(
        owner.key,
        "/v2/sandboxes",
        {
            method: "POST",
            body: JSON.stringify({
                templateID: "pollinations-azure",
                timeout: 300,
            }),
        },
        staging,
    );
    expect(created.status).toBe(201);
    const { sandboxID, domain } = await created.json<{
        sandboxID: string;
        domain: string;
    }>();
    const rawID = azure.boxes[0].id;
    expect(sandboxID).toBe(`${rawID}--staging`);
    expect(domain).toBe("pollinations.app");
    expect(await rows()).toMatchObject([{ sandboxId: rawID }]);
    expect(
        await (
            await fetchGen(owner.key, `/sandboxes/${sandboxID}`, {}, staging)
        ).json(),
    ).toMatchObject({ sandboxID });

    for (const id of [sandboxID, "abc123--staging"]) {
        const response = await fetchGen(
            "",
            "/sandbox/files?path=/x",
            {
                headers: {
                    "e2b-sandbox-id": id,
                    "e2b-sandbox-port": "49983",
                    "x-access-token": "token",
                },
            },
            staging,
        );
        expect(response.status).toBe(200);
        expect(azure.envd.at(-1)?.headers.get("e2b-sandbox-id")).toBe(
            id.slice(0, -"--staging".length),
        );
    }
    const ctx = createExecutionContext();
    const port = await worker.fetch(
        new Request(`https://49983-${sandboxID}.${domain}/files?path=/x`, {
            headers: { "e2b-sandbox-id": sandboxID, "x-access-token": "token" },
        }),
        staging,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(port.status).toBe(200);
    expect(azure.envd.at(-1)?.url).toBe(
        `https://${rawID}--49983.eastus.adcproxy.io/files?path=/x`,
    );
    expect(azure.envd.at(-1)?.headers.get("e2b-sandbox-id")).toBe(rawID);
    expect(
        (
            await fetchGen(
                owner.key,
                `/sandboxes/${sandboxID}`,
                { method: "DELETE" },
                staging,
            )
        ).status,
    ).toBe(204);
    expect(await rows()).toEqual([]);
});
