import {
    createExecutionContext,
    env,
    runDurableObjectAlarm,
    runInDurableObject,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getLogger } from "@logtape/logtape";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    HOLD_TTL_SECONDS,
    heldFromKey,
    keyBudgetLeft,
    releaseWalletHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { disconnectedAt } from "@shared/caller-disconnect.ts";
import {
    apikey as apiKeyTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { createTestApiKey, test } from "@shared/test/fixtures/index.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, vi } from "vitest";
import worker from "../src/index.ts";
import type { SavedElevenSession } from "../src/routes/realtime.ts";

type WebSocketResponse = Response & { webSocket?: WebSocket };
type WebSocketResponseInit = ResponseInit & { webSocket?: WebSocket };

afterEach(() => {
    vi.restoreAllMocks();
});

const scribeTestEnv = {
    ...env,
    ELEVENLABS_API_KEY: "test-eleven-key",
};

async function fetchWorker(
    path: string,
    init: RequestInit = {},
    bindings = env,
) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        bindings,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

async function fetchWorkerWithContext(
    path: string,
    init: RequestInit = {},
    bindings = env,
) {
    const ctx = createExecutionContext();
    const request = new Request(`https://gen.pollinations.ai${path}`, init);
    const response = await worker.fetch(request, bindings, ctx);
    return {
        response: response as WebSocketResponse,
        ctx,
        signal: request.signal,
    };
}

function nextMessage(socket: WebSocket): Promise<unknown> {
    return new Promise((resolve) => {
        socket.addEventListener("message", (event) => resolve(event.data), {
            once: true,
        });
    });
}

async function nextJsonMessage(socket: WebSocket): Promise<unknown> {
    const message = await nextMessage(socket);
    return typeof message === "string" ? JSON.parse(message) : message;
}

function nextJsonMessages(
    socket: WebSocket,
    count: number,
): Promise<unknown[]> {
    return new Promise((resolve) => {
        const messages: unknown[] = [];
        const onMessage = (event: MessageEvent) => {
            messages.push(
                typeof event.data === "string"
                    ? JSON.parse(event.data)
                    : event.data,
            );
            if (messages.length === count) {
                socket.removeEventListener("message", onMessage);
                resolve(messages);
            }
        };
        socket.addEventListener("message", onMessage);
    });
}

function nextClose(socket: WebSocket): Promise<CloseEvent> {
    return new Promise((resolve) => {
        socket.addEventListener("close", (event) => resolve(event), {
            once: true,
        });
    });
}

function zeroAudioBase64(byteLength: number): string {
    return btoa("\0".repeat(byteLength));
}

function mockRealtimeProvider(
    initialMessage?: string,
    estimatedCost = 0,
    model = "openai/gpt-realtime-2.1",
    failAzure = false,
    elevenRecord?: (request: Request) => Response,
) {
    let upstreamRequest: Request | undefined;
    let upstreamClient: WebSocket | undefined;
    let upstreamServer: WebSocket | undefined;
    let upstreamServerAccepted = false;
    const tinybirdRequests: Request[] = [];

    const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const request = new Request(input, init);
            if (request.url.includes("/v0/events?name=generation_event_v2")) {
                tinybirdRequests.push(request);
                return new Response("", { status: 202 });
            }
            // checkBalance fetches the model-stats pipe for estimated pricing.
            if (request.url.includes("public_model_stats.json")) {
                return Response.json({
                    data:
                        estimatedCost > 0
                            ? [
                                  {
                                      model,
                                      avg_cost_usd: estimatedCost,
                                  },
                              ]
                            : [],
                });
            }

            if (elevenRecord && request.url.includes("/convai/conversations/"))
                return elevenRecord(request);

            if (
                failAzure &&
                new URL(request.url).hostname.endsWith(".openai.azure.com")
            )
                return new Response("overloaded", { status: 429 });
            upstreamRequest = request;
            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair) as [
                WebSocket,
                WebSocket,
            ];
            upstreamClient = client;
            upstreamServer = server;
            if (initialMessage) {
                server.accept();
                upstreamServerAccepted = true;
                server.send(initialMessage);
            }
            return new Response(null, {
                status: 101,
                webSocket: client,
            } as WebSocketResponseInit);
        });

    return {
        fetchMock,
        tinybirdRequests,
        get request() {
            if (!upstreamRequest) {
                throw new Error("Expected upstream realtime request");
            }
            return upstreamRequest;
        },
        get server() {
            if (!upstreamServer) {
                throw new Error("Expected upstream realtime WebSocket");
            }
            return upstreamServer;
        },
        get client() {
            if (!upstreamClient) {
                throw new Error("Expected proxy-side upstream WebSocket");
            }
            return upstreamClient;
        },
        get serverAccepted() {
            return upstreamServerAccepted;
        },
        get maybeServer() {
            return upstreamServer;
        },
    };
}

async function waitForUpstreamServer(
    upstream: ReturnType<typeof mockRealtimeProvider>,
) {
    for (let attempt = 0; attempt < 20; attempt++) {
        if (upstream.maybeServer) return upstream.server;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Expected upstream realtime WebSocket");
}

async function getUserBalances(userId: string) {
    const db = drizzle(env.DB);
    const [user] = await db
        .select({
            tierBalance: userTable.tierBalance,
            packBalance: userTable.packBalance,
        })
        .from(userTable)
        .where(eq(userTable.id, userId));
    return user;
}

/** What the key can still spend: its budget less what running holds set aside. */
async function getApiKeyBalance(apiKeyId: string) {
    const [row] = await drizzle(env.DB)
        .select({
            pollenBalance: sql<
                number | null
            >`ROUND(${apiKeyTable.pollenBalance} - ${heldFromKey(apiKeyId)}, 8)`,
        })
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, apiKeyId));
    return row?.pollenBalance;
}

async function waitForApiKeyBalanceAbove(apiKeyId: string, minBalance: number) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const pollenBalance = await getApiKeyBalance(apiKeyId);
        if (pollenBalance != null && pollenBalance > minBalance) {
            return pollenBalance;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return getApiKeyBalance(apiKeyId);
}

async function waitForPackBalanceBelow(userId: string, maxBalance: number) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const user = await getUserBalances(userId);
        if (user?.packBalance != null && user.packBalance < maxBalance) {
            return user;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return getUserBalances(userId);
}

async function waitForTinybirdRequests(
    upstream: ReturnType<typeof mockRealtimeProvider>,
    count = 1,
) {
    for (let attempt = 0; attempt < 20; attempt++) {
        if (upstream.tinybirdRequests.length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

async function openPaidRealtimeSession({
    name,
    bindings = env,
    model = "gpt-realtime-2.1",
    referrer,
    initialProviderMessage,
    byopClientKeyId,
    estimatedCost = 0,
    elevenRecord,
}: {
    name: string;
    bindings?: typeof env;
    model?: string;
    referrer?: string;
    initialProviderMessage?: string;
    byopClientKeyId?: string;
    estimatedCost?: number;
    elevenRecord?: (request: Request) => Response;
}) {
    const {
        key,
        id: apiKeyId,
        userId,
    } = await createTestApiKey({
        name,
        pollenBudget: 1,
        user: { tierBalance: 0, packBalance: 1 },
    });
    if (byopClientKeyId) {
        await drizzle(env.DB)
            .update(apiKeyTable)
            .set({ byopClientKeyId })
            .where(eq(apiKeyTable.id, apiKeyId));
    }
    const upstream = mockRealtimeProvider(
        initialProviderMessage,
        estimatedCost,
        undefined,
        false,
        elevenRecord,
    );
    const headers: Record<string, string> = {
        Authorization: `Bearer ${key}`,
        Upgrade: "websocket",
    };
    if (referrer) headers.Referer = referrer;

    const { response, ctx, signal } = await fetchWorkerWithContext(
        `/v1/realtime?model=${model}`,
        { headers },
        bindings,
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    const initialClientMessage = initialProviderMessage
        ? nextMessage(client)
        : undefined;
    client.accept();
    if (!upstream.serverAccepted) upstream.server.accept();

    return {
        apiKeyId,
        client,
        ctx,
        signal,
        upstream,
        userId,
        initialClientMessage,
    };
}

async function openPaidScribeSession({
    name,
    model = "scribe-realtime",
    path = "/v1/realtime",
}: {
    name: string;
    model?: string;
    path?: "/realtime" | "/v1/realtime";
}) {
    const { key, userId } = await createTestApiKey({
        name,
        pollenBudget: 1,
        user: { tierBalance: 0, packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx, signal } = await fetchWorkerWithContext(
        `${path}?model=${model}`,
        {
            headers: {
                Authorization: `Bearer ${key}`,
                Upgrade: "websocket",
            },
        },
        scribeTestEnv,
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    const initialClientMessage = nextJsonMessage(client);
    client.accept();

    return { client, ctx, signal, upstream, userId, initialClientMessage };
}

type PaidRealtimeSession = Awaited<ReturnType<typeof openPaidRealtimeSession>>;
type RealtimeSession = Pick<PaidRealtimeSession, "client" | "ctx" | "upstream">;

async function closeRealtimeSession(session: RealtimeSession) {
    session.client.close();
    session.upstream.maybeServer?.close();
    await waitOnExecutionContext(session.ctx);
}

async function closeAndReadTelemetry(session: RealtimeSession) {
    await closeRealtimeSession(session);
    await waitForTinybirdRequests(session.upstream);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    return JSON.parse(
        await session.upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
}

const cachedModalityUsageEvent = JSON.stringify({
    type: "response.done",
    response: {
        usage: {
            input_tokens: 100,
            output_tokens: 30,
            input_token_details: {
                text_tokens: 40,
                audio_tokens: 50,
                image_tokens: 10,
                cached_tokens: 30,
                cached_tokens_details: {
                    text_tokens: 10,
                    audio_tokens: 15,
                    image_tokens: 5,
                },
            },
            output_token_details: {
                text_tokens: 20,
                audio_tokens: 10,
            },
        },
    },
});

async function expectClientEventRejected(
    paidApiKey: string,
    event: unknown,
): Promise<void> {
    const upstream = mockRealtimeProvider();

    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-realtime-2",
        {
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                Upgrade: "websocket",
            },
        },
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();

    let upstreamReceived = false;
    upstream.server.addEventListener("message", () => {
        upstreamReceived = true;
    });

    const closeEvent = nextClose(client);
    client.send(JSON.stringify(event));

    await expect(closeEvent).resolves.toMatchObject({
        code: 1008,
        reason: "Realtime input transcription is not supported yet.",
    });
    expect(upstreamReceived).toBe(false);
    await waitOnExecutionContext(ctx);
}

test("proxies OpenAI-compatible realtime WebSockets on both public routes", async ({
    paidApiKey,
}) => {
    for (const path of ["/realtime", "/v1/realtime"] as const) {
        const upstream = mockRealtimeProvider();

        const { response, ctx } = await fetchWorkerWithContext(path, {
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                Upgrade: "websocket",
            },
        });

        expect(response.status).toBe(101);
        expect(response.webSocket).toBeDefined();
        expect(upstream.request.url).toBe(
            "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/realtime?model=gpt-realtime-2-1",
        );
        expect(upstream.request.headers.get("Upgrade")).toBe("websocket");
        // Provider auth uses the Azure key, never the caller's Pollinations key.
        expect(upstream.request.headers.get("api-key")).toBeTruthy();
        expect(upstream.request.headers.get("api-key")).not.toBe(paidApiKey);
        expect(upstream.request.headers.get("Authorization")).toBeNull();
        expect(
            upstream.request.headers.get("OpenAI-Safety-Identifier"),
        ).toMatch(/^[a-f0-9]{64}$/);

        const client = response.webSocket;
        if (!client) throw new Error("Expected downstream WebSocket");
        client.accept();
        upstream.server.accept();

        const upstreamMessage = nextMessage(upstream.server);
        const clientEvent = JSON.stringify({
            type: "session.update",
            session: { instructions: "test" },
        });
        client.send(clientEvent);
        await expect(upstreamMessage).resolves.toBe(clientEvent);

        const downstreamMessage = nextMessage(client);
        const serverEvent = JSON.stringify({
            type: "session.created",
            session: { model: "gpt-realtime-2-1" },
        });
        upstream.server.send(serverEvent);
        // The session reports the public model, never the deployment id.
        await expect(downstreamMessage).resolves.toBe(
            JSON.stringify({
                type: "session.created",
                session: { model: "openai/gpt-realtime-2.1" },
            }),
        );

        client.close();
        upstream.server.close();
        await waitOnExecutionContext(ctx);
        vi.restoreAllMocks();
    }
});

test("forwards the initial Azure session event after listeners are attached", async () => {
    const initialProviderMessage = JSON.stringify({
        type: "session.created",
        session: { model: "gpt-realtime-2-1" },
    });
    const session = await openPaidRealtimeSession({
        name: "azure-realtime-initial-event-key",
        initialProviderMessage,
    });

    // The forwarded event carries the public model identity.
    await expect(session.initialClientMessage).resolves.toBe(
        JSON.stringify({
            type: "session.created",
            session: { model: "openai/gpt-realtime-2.1" },
        }),
    );
    await closeRealtimeSession(session);
});

test("completes both sides of the Azure close handshake", async () => {
    const session = await openPaidRealtimeSession({
        name: "azure-realtime-close-key",
    });
    const clientClose = nextClose(session.client);
    const upstreamClose = nextClose(session.upstream.server);

    session.client.close(1000, "done");

    await expect(clientClose).resolves.toMatchObject({ code: 1000 });
    await expect(upstreamClose).resolves.toMatchObject({ code: 1000 });
    await waitOnExecutionContext(session.ctx);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
});

test("does not reply to an abnormal Azure close", async () => {
    const session = await openPaidRealtimeSession({
        name: "azure-realtime-abnormal-close-key",
    });
    const closeSpy = vi.spyOn(session.upstream.client, "close");

    session.upstream.client.dispatchEvent(
        new CloseEvent("close", { code: 1006, wasClean: false }),
    );

    await waitOnExecutionContext(session.ctx);
    expect(closeSpy).not.toHaveBeenCalled();
});

test("routes the mini model through the working East US 2 deployment", async ({
    paidApiKey,
}) => {
    const upstream = mockRealtimeProvider();

    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-realtime-2.1-mini",
        {
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                Upgrade: "websocket",
            },
        },
    );

    expect(response.status).toBe(101);
    expect(upstream.request.url).toBe(
        "https://myceli-prod-eastus2.openai.azure.com/openai/v1/realtime?model=gpt-realtime-2-1-mini",
    );
    expect(upstream.request.headers.get("api-key")).toBeTruthy();

    response.webSocket?.accept();
    upstream.server.accept();
    response.webSocket?.close();
    upstream.server.close();
    await waitOnExecutionContext(ctx);
});

test("serves GPT Live Transcribe through Azure and bills streamed duration", async () => {
    const { key, userId } = await createTestApiKey({
        name: "gpt-live-transcribe-quest-key",
        pollenBudget: 1,
        user: { tierBalance: 0, packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-live-transcribe",
        {
            headers: {
                Authorization: `Bearer ${key}`,
                Upgrade: "websocket",
            },
        },
    );

    expect(response.status).toBe(101);
    expect(upstream.request.url).toBe(
        "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/realtime?intent=transcription",
    );
    expect(upstream.request.headers.get("api-key")).toBeTruthy();

    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();

    // The proxy enables transcription by default on connect, so the provider
    // receives the injected baseline session.update before the client's own.
    const injectedUpdate = nextMessage(upstream.server);
    await expect(injectedUpdate).resolves.toBe(
        JSON.stringify({
            type: "session.update",
            session: {
                type: "transcription",
                audio: {
                    input: {
                        format: { type: "audio/pcm", rate: 24000 },
                        transcription: { model: "test-gpt-live-transcribe" },
                    },
                },
            },
        }),
    );

    const forwardedUpdate = nextMessage(upstream.server);
    const sessionUpdate = JSON.stringify({
        type: "session.update",
        session: {
            type: "transcription",
            audio: {
                input: {
                    transcription: { model: "gpt-live-transcribe" },
                },
            },
        },
    });
    client.send(sessionUpdate);
    await expect(forwardedUpdate).resolves.toBe(
        JSON.stringify({
            type: "session.update",
            session: {
                type: "transcription",
                audio: {
                    input: {
                        transcription: {
                            model: "test-gpt-live-transcribe",
                        },
                    },
                },
            },
        }),
    );

    const updated = nextJsonMessage(client);
    upstream.server.send(
        JSON.stringify({
            type: "session.updated",
            session: {
                type: "transcription",
                audio: {
                    input: {
                        transcription: {
                            model: "test-gpt-live-transcribe",
                        },
                    },
                },
            },
        }),
    );
    await expect(updated).resolves.toMatchObject({
        type: "session.updated",
        session: {
            audio: {
                input: {
                    transcription: { model: "openai/gpt-live-transcribe" },
                },
            },
        },
    });

    const completed = nextJsonMessage(client);
    upstream.server.send(
        JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "item_1",
            content_index: 0,
            transcript: "hello",
            usage: { type: "duration", seconds: 60 },
        }),
    );
    await expect(completed).resolves.toMatchObject({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "hello",
    });

    client.close();
    upstream.server.close();
    await waitOnExecutionContext(ctx);
    await waitForTinybirdRequests(upstream);
    expect(upstream.tinybirdRequests).toHaveLength(1);
    const telemetry = JSON.parse(
        await upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
    const balances = await getUserBalances(userId);
    const expectedCost = 0.017;
    const expectedPrice = roundPollenLedgerAmount(expectedCost * 0.75);
    // Live sessions have no cost known up front, so the paid balance pays.
    expect(balances?.packBalance).toBeCloseTo(1 - expectedPrice, 8);
    expect(balances?.tierBalance).toBe(0);
    expect(telemetry.resolvedModelRequested).toBe("openai/gpt-live-transcribe");
    expect(telemetry.modelUsed).toBe("openai/gpt-live-transcribe");
    expect(telemetry.modelProviderUsed).toBe("azure");
    expect(telemetry.tokenCountPromptAudioSeconds).toBe(60);
    expect(telemetry.totalCost).toBeCloseTo(expectedCost, 12);
    expect(telemetry.totalPrice).toBeCloseTo(expectedPrice, 12);
});

async function openLiveSession(name: string) {
    const { key, userId } = await createTestApiKey({
        name,
        pollenBudget: 1,
        user: { tierBalance: 0, packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-live-1.2",
        {
            headers: {
                Authorization: `Bearer ${key}`,
                Upgrade: "websocket",
            },
        },
    );
    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();
    return { client, ctx, upstream, userId };
}

test("serves GPT-Live through Azure and bills the final session seconds after the client leaves", async () => {
    const { client, ctx, upstream, userId } =
        await openLiveSession("gpt-live-paid-key");
    expect(upstream.request.url).toBe(
        "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/live/sessions",
    );
    expect(upstream.request.headers.get("api-key")).toBeTruthy();

    const forwardedStart = nextJsonMessage(upstream.server);
    client.send(
        JSON.stringify({
            type: "session.start",
            session: { model: "gpt-live-1.2", instructions: "hi" },
        }),
    );
    await expect(forwardedStart).resolves.toEqual({
        type: "session.start",
        session: { model: "gpt-live-1-2", instructions: "hi" },
    });

    const started = nextJsonMessage(client);
    upstream.server.send(
        JSON.stringify({
            type: "session.started",
            session: { model: "gpt-live-1-2", delegation: { type: "client" } },
        }),
    );
    await expect(started).resolves.toMatchObject({
        session: { model: "openai/gpt-live-1.2" },
    });
    upstream.server.send(
        JSON.stringify({
            type: "session.usage.updated",
            usage: { seconds: 30 },
        }),
    );

    // Leaving asks the provider to close and waits for its final total.
    const closeRequest = nextJsonMessage(upstream.server);
    client.close();
    await expect(closeRequest).resolves.toEqual({ type: "session.close" });
    upstream.server.send(
        JSON.stringify({
            type: "session.closed",
            reason: "close_requested",
            usage: { seconds: 60 },
        }),
    );
    await waitOnExecutionContext(ctx);
    await waitForTinybirdRequests(upstream);
    expect(upstream.tinybirdRequests).toHaveLength(1);
    const telemetry = JSON.parse(
        await upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
    const expectedCost = 0.05;
    const expectedPrice = roundPollenLedgerAmount(expectedCost * 0.75);
    expect(telemetry.modelUsed).toBe("openai/gpt-live-1.2");
    expect(telemetry.modelProviderUsed).toBe("azure");
    expect(telemetry.tokenCountPromptAudioSeconds).toBe(60);
    expect(telemetry.totalCost).toBeCloseTo(expectedCost, 12);
    expect(telemetry.totalPrice).toBeCloseTo(expectedPrice, 12);
    expect((await getUserBalances(userId))?.packBalance).toBeCloseTo(
        1 - expectedPrice,
        8,
    );
});

test("closes GPT-Live sessions that ask OpenAI to run the backend model", async () => {
    const { client, ctx, upstream } = await openLiveSession(
        "gpt-live-delegation-key",
    );
    const closed = nextClose(client);
    client.send(
        JSON.stringify({
            type: "session.start",
            session: { delegation: { type: "responses" } },
        }),
    );
    await expect(closed).resolves.toMatchObject({
        code: 1008,
        reason: "GPT-Live sessions support only client delegation.",
    });
    upstream.server.close();
    await waitOnExecutionContext(ctx);
});

test("refuses publishable keys, which only identify an app", async () => {
    const { key } = await createTestApiKey({
        name: "publishable-realtime-key",
        type: "publishable",
        user: { packBalance: 10 },
    });

    const { response, ctx } = await fetchWorkerWithContext(
        `/v1/realtime?model=gpt-realtime-2&key=${encodeURIComponent(key)}`,
        { headers: { Upgrade: "websocket" } },
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toContain("only identify your app");
    await waitOnExecutionContext(ctx);
});

// The final usage report can overrun a session's hold, so an x402 prepaid
// account could overdraw past its credit.
test("refuses prepaid keys before calling the provider", async () => {
    const { key } = await createTestApiKey({
        name: "prepaid-realtime-key",
        createdVia: "x402",
        user: { packBalance: 10 },
    });

    for (const path of ["/realtime", "/v1/realtime"]) {
        const { response, ctx } = await fetchWorkerWithContext(
            `${path}?model=gpt-realtime-2`,
            {
                headers: {
                    Authorization: `Bearer ${key}`,
                    Upgrade: "websocket",
                },
            },
        );
        expect(response.status, path).toBe(403);
        expect(await response.text()).toContain(
            "https://enter.pollinations.ai",
        );
        await waitOnExecutionContext(ctx);
    }
});

test.each([
    [
        "/realtime",
        "scribe-realtime",
        "elevenlabs/scribe-v2-realtime",
        "scribe_v2_realtime",
    ],
    [
        "/v1/realtime",
        "scribe-realtime",
        "elevenlabs/scribe-v2-realtime",
        "scribe_v2_realtime",
    ],
    [
        "/realtime",
        "elevenlabs/scribe-v3-live",
        "elevenlabs/scribe-v3-live",
        "scribe_v3_live",
    ],
    [
        "/v1/realtime",
        "elevenlabs/scribe-v3-live",
        "elevenlabs/scribe-v3-live",
        "scribe_v3_live",
    ],
] as const)(
    "serves Scribe through the OpenAI protocol on %s",
    async (path, model, canonicalModel, upstreamModel) => {
        const session = await openPaidScribeSession({
            name: `scribe-openai-${path}-key`,
            path,
            model,
        });
        await expect(session.initialClientMessage).resolves.toMatchObject({
            type: "session.created",
            session: { type: "transcription" },
        });

        const updated = nextJsonMessage(session.client);
        session.client.send(
            JSON.stringify({
                type: "session.update",
                session: {
                    type: "transcription",
                    audio: {
                        input: {
                            format: { type: "audio/pcm", rate: 24_000 },
                            transcription: {
                                model,
                                prompt: "contexte",
                                languages: ["fr", "en"],
                            },
                            turn_detection: {
                                type: "server_vad",
                                threshold: 0.4,
                                silence_duration_ms: 1500,
                            },
                        },
                    },
                },
            }),
        );
        await expect(updated).resolves.toMatchObject({
            type: "session.updated",
            session: {
                type: "transcription",
                audio: {
                    input: {
                        transcription: {
                            model: canonicalModel,
                            prompt: "contexte",
                            languages: ["fr", "en"],
                        },
                        turn_detection: {
                            type: "server_vad",
                            threshold: 0.4,
                            silence_duration_ms: 1500,
                        },
                    },
                },
            },
        });

        session.client.send(
            JSON.stringify({
                type: "input_audio_buffer.append",
                audio: zeroAudioBase64(4800),
            }),
        );
        const server = await waitForUpstreamServer(session.upstream);
        server.accept();
        const upstreamMessage = nextMessage(server);
        await expect(upstreamMessage).resolves.toBe(
            JSON.stringify({
                message_type: "input_audio_chunk",
                audio_base_64: zeroAudioBase64(4800),
                previous_text: "contexte",
            }),
        );

        const upstreamUrl = new URL(session.upstream.request.url);
        expect(Object.fromEntries(upstreamUrl.searchParams)).toEqual({
            model_id: upstreamModel,
            audio_format: "pcm_24000",
            commit_strategy: "vad",
            language_code: "fr",
            secondary_languages: "en",
            vad_threshold: "0.4",
            vad_silence_threshold_secs: "1.5",
        });
        expect(session.upstream.request.headers.get("xi-api-key")).toBeTruthy();
        expect(
            session.upstream.request.headers.get("Authorization"),
        ).toBeNull();

        const transcriptEvents = nextJsonMessages(session.client, 3);
        server.send(
            JSON.stringify({
                message_type: "partial_transcript",
                text: "bon",
            }),
        );
        server.send(
            JSON.stringify({
                message_type: "partial_transcript",
                text: "bonjour",
            }),
        );
        server.send(
            JSON.stringify({
                message_type: "committed_transcript",
                text: "bonjour",
            }),
        );
        const [firstDelta, secondDelta, completed] = await transcriptEvents;
        expect(firstDelta).toMatchObject({
            type: "conversation.item.input_audio_transcription.delta",
            delta: "bon",
        });
        expect(secondDelta).toMatchObject({
            type: "conversation.item.input_audio_transcription.delta",
            delta: "jour",
        });
        expect(completed).toMatchObject({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: "bonjour",
        });

        const telemetry = await closeAndReadTelemetry(session);
        expect(telemetry.requestPath).toBe(path);
        expect(telemetry.resolvedModelRequested).toBe(canonicalModel);
        expect(telemetry.totalCost).toBeCloseTo((0.1 * 0.22) / 3600, 12);
        expect(telemetry.tokenCountPromptAudioSeconds).toBeCloseTo(0.1, 8);
    },
);

test("accepts compatible Scribe session updates after streaming starts", async () => {
    const session = await openPaidScribeSession({
        name: "scribe-realtime-mid-session-update-key",
    });
    await session.initialClientMessage;

    session.client.send(
        JSON.stringify({
            type: "input_audio_buffer.append",
            audio: zeroAudioBase64(4800),
        }),
    );
    const server = await waitForUpstreamServer(session.upstream);
    server.accept();
    await nextMessage(server);

    const updated = nextJsonMessage(session.client);
    session.client.send(
        JSON.stringify({
            type: "session.update",
            session: {
                type: "transcription",
                audio: {
                    input: {
                        transcription: {
                            model: "scribe-realtime",
                            prompt: "new context",
                        },
                    },
                },
            },
        }),
    );
    await expect(updated).resolves.toMatchObject({
        type: "session.updated",
        session: {
            type: "transcription",
            audio: {
                input: {
                    transcription: {
                        model: "elevenlabs/scribe-v2-realtime",
                        prompt: "new context",
                    },
                },
            },
        },
    });

    const contextualAudio = nextMessage(server);
    session.client.send(
        JSON.stringify({
            type: "input_audio_buffer.append",
            audio: zeroAudioBase64(4800),
        }),
    );
    await expect(contextualAudio).resolves.toBe(
        JSON.stringify({
            message_type: "input_audio_chunk",
            audio_base_64: zeroAudioBase64(4800),
            previous_text: "new context",
        }),
    );

    const incompatible = nextJsonMessage(session.client);
    session.client.send(
        JSON.stringify({
            type: "session.update",
            session: {
                audio: {
                    input: {
                        transcription: { languages: ["fr"] },
                    },
                },
            },
        }),
    );
    await expect(incompatible).resolves.toMatchObject({
        type: "error",
        error: {
            type: "invalid_request_error",
            param: "session.audio.input",
        },
    });

    await closeAndReadTelemetry(session);
});

test.each([
    [{ type: "audio/pcm", rate: 24_000 }, "pcm_24000", 48_000],
    [{ type: "audio/pcmu" }, "ulaw_8000", 8000],
] as const)(
    "bills one streamed second of OpenAI %j audio at the exact Scribe rate",
    async (format, upstreamFormat, bytesPerSecond) => {
        const session = await openPaidScribeSession({
            name: `scribe-realtime-${upstreamFormat}-key`,
        });
        await session.initialClientMessage;
        const updated = nextMessage(session.client);
        session.client.send(
            JSON.stringify({
                type: "session.update",
                session: {
                    type: "transcription",
                    audio: {
                        input: {
                            format,
                            transcription: { model: "scribe-realtime" },
                            turn_detection: null,
                        },
                    },
                },
            }),
        );
        await updated;
        session.client.send(
            JSON.stringify({
                type: "input_audio_buffer.append",
                audio: zeroAudioBase64(bytesPerSecond),
            }),
        );
        const server = await waitForUpstreamServer(session.upstream);
        server.accept();
        await nextMessage(server);
        expect(
            new URL(session.upstream.request.url).searchParams.get(
                "audio_format",
            ),
        ).toBe(upstreamFormat);

        const telemetry = await closeAndReadTelemetry(session);
        const user = await waitForPackBalanceBelow(session.userId, 1);
        const expectedCharge = 0.22 / 3600;
        const expectedLedgerCharge = roundPollenLedgerAmount(expectedCharge);
        expect(user?.packBalance).toBeCloseTo(1 - expectedLedgerCharge, 8);
        expect(telemetry.eventType).toBe("generate.realtime");
        expect(telemetry.resolvedModelRequested).toBe(
            "elevenlabs/scribe-v2-realtime",
        );
        expect(telemetry.modelProviderUsed).toBe("elevenlabs");
        expect(telemetry.tokenCountPromptAudioSeconds).toBe(1);
        expect(telemetry.totalCost).toBeCloseTo(expectedCharge, 12);
        expect(telemetry.totalPrice).toBeCloseTo(expectedLedgerCharge, 12);
    },
);

test("returns OpenAI errors for invalid Scribe events without billing", async () => {
    const session = await openPaidScribeSession({
        name: "scribe-realtime-malformed-audio-key",
    });
    await session.initialClientMessage;
    const error = nextJsonMessage(session.client);
    session.client.send(
        JSON.stringify({
            type: "input_audio_buffer.append",
            audio: "not base64!",
        }),
    );
    await expect(error).resolves.toMatchObject({
        type: "error",
        error: {
            type: "invalid_request_error",
            code: "invalid_value",
        },
    });
    await closeRealtimeSession(session);
    await vi.waitFor(() =>
        expect(disconnectedAt(session.signal)).toBeTypeOf("number"),
    );
    expect(session.upstream.maybeServer).toBeUndefined();
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
});

test("closes a Scribe session whose queued audio overflows", async () => {
    const session = await openPaidScribeSession({
        name: "scribe-realtime-queue-overflow-key",
    });
    await session.initialClientMessage;
    // Hold the provider connection so appended audio stays queued.
    const original = session.upstream.fetchMock.getMockImplementation();
    let release = () => {};
    session.upstream.fetchMock.mockImplementation((input, init) =>
        new Request(input, init).url.includes("elevenlabs")
            ? new Promise((resolve) => {
                  release = () => resolve(new Response(null, { status: 503 }));
              })
            : (original as typeof fetch)(input, init),
    );
    const error = nextJsonMessage(session.client);
    const closed = nextClose(session.client);
    const append = JSON.stringify({
        type: "input_audio_buffer.append",
        audio: zeroAudioBase64(32),
    });
    for (let i = 0; i <= 512; i++) session.client.send(append);
    await expect(error).resolves.toMatchObject({
        type: "error",
        error: { message: "Realtime audio queue is full." },
    });
    expect((await closed).code).toBe(1008);
    release();
    await closeRealtimeSession(session);
    expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
});

test("sanitizes Scribe provider errors and settles accepted audio", async () => {
    const session = await openPaidScribeSession({
        name: "scribe-realtime-provider-error-key",
    });
    await session.initialClientMessage;
    session.client.send(
        JSON.stringify({
            type: "input_audio_buffer.append",
            audio: zeroAudioBase64(48_000),
        }),
    );
    const server = await waitForUpstreamServer(session.upstream);
    server.accept();
    await nextMessage(server);

    const providerError = nextJsonMessage(session.client);
    const clientClose = nextClose(session.client);
    server.send(
        JSON.stringify({
            message_type: "quota_exceeded",
            error: "provider account details",
        }),
    );

    await expect(providerError).resolves.toMatchObject({
        type: "error",
        error: {
            type: "server_error",
            code: "provider_error",
            message: "Realtime transcription failed.",
        },
    });
    await expect(clientClose).resolves.toMatchObject({ code: 1011 });
    await waitOnExecutionContext(session.ctx);
    await waitForTinybirdRequests(session.upstream);
    const telemetry = JSON.parse(
        await session.upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
    expect(telemetry.tokenCountPromptAudioSeconds).toBe(1);
});

test("removes the provider-specific Scribe route and query schema", async () => {
    const { key } = await createTestApiKey({
        name: "scribe-realtime-invalid-query-key",
        user: { packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const removed = await fetchWorker("/v1/audio/transcriptions/realtime", {
        headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" },
    });
    const providerQuery = await fetchWorker(
        "/v1/realtime?model=scribe-realtime&audio_format=pcm_16000",
        {
            headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" },
        },
    );

    expect(removed.status).toBe(404);
    expect(providerQuery.status).toBe(400);
    expect(upstream.fetchMock).not.toHaveBeenCalled();
});

test("enforces paid-only and model permissions for Scribe Realtime", async () => {
    mockRealtimeProvider();
    const questOnly = await createTestApiKey({
        name: "scribe-realtime-quest-only-key",
        user: { tierBalance: 1, packBalance: 0 },
    });
    const emptyPermissions = await createTestApiKey({
        name: "scribe-realtime-empty-permissions-key",
        allowedModels: [],
        user: { packBalance: 1 },
    });
    const path = "/v1/realtime?model=scribe-realtime";
    const questResponse = await fetchWorker(path, {
        headers: {
            Authorization: `Bearer ${questOnly.key}`,
            Upgrade: "websocket",
        },
    });
    const permissionResponse = await fetchWorker(path, {
        headers: {
            Authorization: `Bearer ${emptyPermissions.key}`,
            Upgrade: "websocket",
        },
    });

    expect(questResponse.status).toBe(402);
    expect(permissionResponse.status).toBe(403);
    expect(await permissionResponse.text()).toContain(
        `https://enter.pollinations.ai/grant?id=${emptyPermissions.id}&category=realtime`,
    );
});

test("does not forward a query-string key to ElevenLabs", async () => {
    const { key } = await createTestApiKey({
        name: "scribe-realtime-query-key",
        user: { packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        `/v1/realtime?model=scribe-realtime&key=${encodeURIComponent(key)}`,
        { headers: { Upgrade: "websocket" } },
        scribeTestEnv,
    );
    response.webSocket?.accept();
    response.webSocket?.send(
        JSON.stringify({
            type: "input_audio_buffer.append",
            audio: zeroAudioBase64(4800),
        }),
    );
    const server = await waitForUpstreamServer(upstream);
    server.accept();
    await nextMessage(server);

    expect(response.status).toBe(101);
    expect(upstream.request.url).not.toContain(key);
    expect(upstream.request.headers.get("xi-api-key")).toBeTruthy();
    const upstreamClose = nextClose(server);
    response.webSocket?.close();
    await upstreamClose;
    await waitOnExecutionContext(ctx);
});

test("rejects non-WebSocket realtime requests before calling OpenAI", async ({
    paidApiKey,
}) => {
    const upstreamFetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({}));

    const response = await fetchWorker("/v1/realtime?model=gpt-realtime-2", {
        headers: { Authorization: `Bearer ${paidApiKey}` },
    });

    expect(response.status).toBe(426);
    expect(await response.text()).toBe("Expected Upgrade: websocket");
    expect(upstreamFetch).not.toHaveBeenCalled();
});

test("rejects unsupported realtime models before calling OpenAI", async ({
    paidApiKey,
}) => {
    const upstreamFetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({}));

    const response = await fetchWorker("/v1/realtime?model=gpt-realtime-mini", {
        headers: {
            Authorization: `Bearer ${paidApiKey}`,
            Upgrade: "websocket",
        },
    });

    expect(response.status).toBe(400);
    expect(upstreamFetch).not.toHaveBeenCalled();
});

test("rejects unsupported realtime query parameters before calling OpenAI", async ({
    paidApiKey,
}) => {
    const upstreamFetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({}));

    const response = await fetchWorker(
        "/v1/realtime?model=gpt-realtime-2&intent=transcription",
        {
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                Upgrade: "websocket",
            },
        },
    );

    expect(response.status).toBe(400);
    expect(upstreamFetch).not.toHaveBeenCalled();
});

test("closes instead of forwarding unsupported input transcription config", async ({
    paidApiKey,
}) => {
    await expectClientEventRejected(paidApiKey, {
        type: "session.update",
        session: {
            input_audio_transcription: { model: "gpt-4o-transcribe" },
        },
    });
});

test("closes instead of forwarding transcription session client events", async ({
    paidApiKey,
}) => {
    await expectClientEventRejected(paidApiKey, {
        type: "transcription_session.update",
        session: { turn_detection: null },
    });
});

test("closes instead of forwarding transcription session type updates", async ({
    paidApiKey,
}) => {
    await expectClientEventRejected(paidApiKey, {
        type: "session.update",
        session: { type: "transcription" },
    });
});

test("closes instead of forwarding nested transcription session config", async ({
    paidApiKey,
}) => {
    await expectClientEventRejected(paidApiKey, {
        type: "session.update",
        session: {
            audio: {
                input: {
                    transcription: { model: "gpt-realtime-whisper" },
                },
            },
        },
    });
});

test("closes instead of forwarding client input transcription events", async ({
    paidApiKey,
}) => {
    await expectClientEventRejected(paidApiKey, {
        type: "conversation.item.input_audio_transcription.delta",
        delta: "hello",
    });
});

test("closes instead of forwarding upstream input transcription events", async () => {
    const session = await openPaidRealtimeSession({
        name: "upstream-transcription-realtime-key",
    });

    let clientReceived = false;
    session.client.addEventListener("message", () => {
        clientReceived = true;
    });

    const closeEvent = nextClose(session.client);
    session.upstream.server.send(
        JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta",
            usage: { input_tokens: 10 },
        }),
    );

    await expect(closeEvent).resolves.toMatchObject({
        code: 1008,
        reason: "Realtime input transcription is not supported yet.",
    });
    expect(clientReceived).toBe(false);
    session.upstream.server.close();
    await waitForTinybirdRequests(session.upstream);
    await waitOnExecutionContext(session.ctx);

    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeLessThan(1);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    const telemetry = JSON.parse(
        await session.upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
    expect(telemetry.tokenCountPromptText).toBe(10);
});

test("deducts aggregate session usage from paid pack balance on close", async () => {
    const session = await openPaidRealtimeSession({
        name: "paid-budgeted-realtime-key",
    });

    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                input_tokens: 135,
                output_tokens: 75,
                input_token_details: {
                    text_tokens: 100,
                    audio_tokens: 10,
                    image_tokens: 5,
                    cached_tokens: 20,
                    cached_tokens_details: {
                        text_tokens: 20,
                        audio_tokens: 0,
                        image_tokens: 0,
                    },
                },
                output_token_details: {
                    text_tokens: 50,
                    audio_tokens: 25,
                },
            },
        },
    });

    session.upstream.server.send(usageEvent);
    session.upstream.server.send(usageEvent);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session.upstream.tinybirdRequests).toHaveLength(0);

    const telemetry = await closeAndReadTelemetry(session);
    const user = await waitForPackBalanceBelow(session.userId, 1);

    const expectedCharge = 0.003553 * 2 * 0.75;
    expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(telemetry.eventType).toBe("generate.realtime");
    expect(telemetry.responseStatus).toBe(200);
    expect(telemetry.resolvedModelRequested).toBe("openai/gpt-realtime-2.1");
    expect(telemetry.modelProviderUsed).toBe("azure");
    expect(telemetry.tokenCountPromptText).toBe(200);
    expect(telemetry.tokenCountPromptCached).toBe(40);
    expect(telemetry.tokenCountPromptAudio).toBe(20);
    expect(telemetry.tokenCountPromptImage).toBe(10);
    expect(telemetry.tokenCountCompletionText).toBe(100);
    expect(telemetry.tokenCountCompletionAudio).toBe(50);
    expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 8);
});

test.each([
    [
        "openai/gpt-realtime-2.1-mini",
        0.01578,
        false,
        "about $0.0158 (7-day model median)",
    ],
    [
        "openai/gpt-realtime-2.1",
        0.006541,
        false,
        "about $0.0065 (7-day model median)",
    ],
    [
        "openai/gpt-realtime-2.1",
        0.04,
        true,
        "$0.0500 (7-day model median plus 25% app markup)",
    ],
] as const)(
    "explains the estimated budget before opening %s (median %s, app markup %s)",
    async (model, median, withMarkup, expectedEstimate) => {
        const budget = withMarkup ? 0.045 : 0.0027;
        const { key, id, userId } = await createTestApiKey({
            pollenBudget: budget,
            user: { tierBalance: 0, packBalance: 1 },
        });
        if (withMarkup) {
            const app = await createTestApiKey({
                type: "publishable",
                metadata: { earningsEnabled: true },
            });
            await drizzle(env.DB)
                .update(apiKeyTable)
                .set({ byopClientKeyId: app.id })
                .where(eq(apiKeyTable.id, id));
        }
        const upstream = mockRealtimeProvider(undefined, median, model);
        const response = await fetchWorker(`/v1/realtime?model=${model}`, {
            headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" },
        });
        expect(response.status).toBe(402);
        const body = await response.json<{
            error: { message: string; code: string; fixUrl: string };
        }>();
        expect(body.error.code).toBe("KEY_BUDGET_EXHAUSTED");
        expect(body.error.message).toContain(
            `This key has $${budget.toFixed(4)} left.`,
        );
        expect(body.error.message).toContain(
            `Opening a session needs ${expectedEstimate}.`,
        );
        expect(new URL(body.error.fixUrl).searchParams.get("id")).toBe(id);
        expect(upstream.maybeServer).toBeUndefined();
        expect(await getApiKeyBalance(id)).toBe(budget);
        expect((await getUserBalances(userId))?.packBalance).toBe(1);
    },
);

async function walletHoldAmounts(userId: string) {
    const { results } = await env.DB.prepare(
        "SELECT amount FROM wallet_hold WHERE user_id = ?",
    )
        .bind(userId)
        .all<{ amount: number }>();
    return results.map(({ amount }) => amount);
}

async function waitForWalletHolds(userId: string, expected: number[]) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const amounts = await walletHoldAmounts(userId);
        if (JSON.stringify(amounts) === JSON.stringify(expected))
            return amounts;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return walletHoldAmounts(userId);
}

async function openRealtimeSocket(key: string) {
    return fetchWorkerWithContext("/v1/realtime?model=gpt-realtime-2.1", {
        headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" },
    });
}

test("holds funds for each open realtime session, so the balance bounds parallel sessions", async () => {
    const { key, userId } = await createTestApiKey({
        name: "realtime-session-hold-key",
        user: { tierBalance: 0, packBalance: 0.25 },
    });
    const upstream = mockRealtimeProvider();

    const first = await openRealtimeSocket(key);
    expect(first.response.status).toBe(101);
    expect(await walletHoldAmounts(userId)).toEqual([0.25]);

    const second = await openRealtimeSocket(key);
    expect(second.response.status).toBe(402);
    await waitOnExecutionContext(second.ctx);

    const client = first.response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();
    await closeRealtimeSession({ client, ctx: first.ctx, upstream });

    expect(await waitForWalletHolds(userId, [])).toEqual([]);
    expect((await getUserBalances(userId))?.packBalance).toBe(0.25);
});

test("grows a realtime session's hold with its usage and ends the session when the balance runs out", async () => {
    const { key, id, userId } = await createTestApiKey({
        name: "realtime-growing-hold-key",
        user: { tierBalance: 0, packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await openRealtimeSocket(key);
    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();
    // 10,000 output audio tokens: $0.64 cost, $0.48 price.
    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                output_tokens: 10_000,
                output_token_details: { audio_tokens: 10_000 },
            },
        },
    });

    upstream.server.send(usageEvent);
    expect(await waitForWalletHolds(userId, [0.73])).toEqual([0.73]);

    const messages: { type?: string; error?: { code?: string } }[] = [];
    client.addEventListener("message", ({ data }) => {
        if (typeof data === "string") messages.push(JSON.parse(data));
    });
    const closed = nextClose(client);
    // $0.96 spent needs a $1.21 hold, more than the $1 balance.
    upstream.server.send(usageEvent);
    await expect(closed).resolves.toMatchObject({ code: 1008 });
    expect(messages.at(-1)).toMatchObject({
        type: "error",
        error: { code: "insufficient_balance" },
    });
    await waitOnExecutionContext(ctx);

    const user = await waitForPackBalanceBelow(userId, 0.5);
    expect(user?.packBalance).toBeCloseTo(1 - 0.96, 8);
    expect(await waitForWalletHolds(userId, [])).toEqual([]);
    // A key without a budget reserves nothing as the hold grows.
    expect(await getApiKeyBalance(id)).toBeNull();
});

test("ends a realtime session at once when D1 refuses its hold raise, without retrying", async () => {
    const { key } = await createTestApiKey({
        name: "realtime-refused-hold-key",
        user: { tierBalance: 0, packBalance: 2 },
    });
    let raises = 0;
    const refuse = async () => {
        raises++;
        throw new Error(
            "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
        );
    };
    // Refuses only the hold raise, beneath the retry the Worker adds.
    const refusingDb = {
        prepare: (query: string) => {
            if (!query.includes("UPDATE wallet_hold SET amount"))
                return env.DB.prepare(query);
            const stmt = {
                bind: () => stmt,
                first: refuse,
                raw: refuse,
                all: refuse,
                run: refuse,
            };
            return stmt;
        },
        batch: (list: D1PreparedStatement[]) => env.DB.batch(list),
    } as unknown as D1Database;
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-realtime-2.1",
        { headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" } },
        { ...env, DB: refusingDb },
    );
    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();
    const closed = nextClose(client);

    // Spending past the first hold needs a raise; the session keeps
    // forwarding meanwhile, so a refusal must end it now.
    upstream.server.send(
        JSON.stringify({
            type: "response.done",
            response: {
                usage: {
                    output_tokens: 10_000,
                    output_token_details: { audio_tokens: 10_000 },
                },
            },
        }),
    );
    await expect(closed).resolves.toMatchObject({ code: 1008 });
    expect(raises).toBe(1);
    await waitOnExecutionContext(ctx);
});

// 10,000 output audio tokens: $0.48 price.
const audioUsageEvent = JSON.stringify({
    type: "response.done",
    response: {
        usage: {
            output_tokens: 10_000,
            output_token_details: { audio_tokens: 10_000 },
        },
    },
});

async function openBudgetedRealtimeSession(pollenBudget: number) {
    const { key, id, userId } = await createTestApiKey({
        pollenBudget,
        user: { tierBalance: 0, packBalance: 2 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await openRealtimeSocket(key);
    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();
    return { apiKeyId: id, userId, client, ctx, upstream };
}

async function waitForApiKeyBalance(apiKeyId: string, expected: number) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const balance = await getApiKeyBalance(apiKeyId);
        if (balance != null && Math.abs(balance - expected) < 1e-8)
            return balance;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return getApiKeyBalance(apiKeyId);
}

test("grows a realtime session's key budget reservation with its hold and settles it exactly", async () => {
    const session = await openBudgetedRealtimeSession(5);
    expect(await walletHoldAmounts(session.userId)).toEqual([0.25]);
    expect(await getApiKeyBalance(session.apiKeyId)).toBeCloseTo(4.75, 8);

    session.upstream.server.send(audioUsageEvent);
    expect(await waitForWalletHolds(session.userId, [0.73])).toEqual([0.73]);
    expect(await waitForApiKeyBalance(session.apiKeyId, 4.27)).toBeCloseTo(
        4.27,
        8,
    );

    await closeRealtimeSession(session);
    expect(await waitForWalletHolds(session.userId, [])).toEqual([]);
    expect(await waitForApiKeyBalance(session.apiKeyId, 4.52)).toBeCloseTo(
        5 - 0.48,
        8,
    );
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        2 - 0.48,
        8,
    );
});

test("settles a realtime key budget exactly when the session closes during a reservation", async () => {
    const session = await openBudgetedRealtimeSession(5);
    session.upstream.server.send(audioUsageEvent);
    await closeRealtimeSession(session);

    expect(await waitForWalletHolds(session.userId, [])).toEqual([]);
    const packSpent =
        2 - ((await getUserBalances(session.userId))?.packBalance ?? 0);
    const keySpent = 5 - ((await getApiKeyBalance(session.apiKeyId)) ?? 0);
    expect(keySpent).toBeCloseTo(packSpent, 8);
});

test("ends a realtime session when its key budget runs out, like an empty wallet", async () => {
    const session = await openBudgetedRealtimeSession(0.6);

    // $0.48 spent: the hold grows to $0.73 and the key gives all it has.
    session.upstream.server.send(audioUsageEvent);
    expect(await waitForWalletHolds(session.userId, [0.73])).toEqual([0.73]);
    expect(await waitForApiKeyBalance(session.apiKeyId, 0)).toBeCloseTo(0, 8);

    const messages: { type?: string; error?: { code?: string } }[] = [];
    session.client.addEventListener("message", ({ data }) => {
        if (typeof data === "string") messages.push(JSON.parse(data));
    });
    const closed = nextClose(session.client);
    // $0.624 spent is more than the $0.60 key budget, though the $0.73 wallet
    // hold still covers it.
    session.upstream.server.send(
        JSON.stringify({
            type: "response.done",
            response: {
                usage: {
                    output_tokens: 3_000,
                    output_token_details: { audio_tokens: 3_000 },
                },
            },
        }),
    );
    await expect(closed).resolves.toMatchObject({ code: 1008 });
    expect(messages.at(-1)).toMatchObject({
        type: "error",
        error: { code: "insufficient_balance" },
    });
    await waitOnExecutionContext(session.ctx);

    expect(await waitForWalletHolds(session.userId, [])).toEqual([]);
    const user = await waitForPackBalanceBelow(session.userId, 1.5);
    expect(user?.packBalance).toBeCloseTo(2 - 0.624, 8);
    // The last usage report overran the key by what it had not reserved.
    expect(await getApiKeyBalance(session.apiKeyId)).toBeCloseTo(
        0.6 - 0.624,
        8,
    );
});

test("renews a realtime session's hold before it stops counting", async () => {
    // A key reservation above the usage, so only the hold's age renews it.
    const session = await openPaidRealtimeSession({
        name: "realtime-renewed-hold-key",
        estimatedCost: 0.2,
    });
    const { userId } = session;
    const hold = () =>
        env.DB.prepare(
            "SELECT amount, created_at FROM wallet_hold WHERE user_id = ?",
        )
            .bind(userId)
            .first<{ amount: number; created_at: number }>();
    // In D1 the session's one hold is a second from expiring.
    const { results } = await env.DB.prepare(
        "UPDATE wallet_hold SET created_at = unixepoch() - ? WHERE user_id = ? RETURNING amount, created_at",
    )
        .bind(HOLD_TTL_SECONDS - 1, userId)
        .all<{ amount: number; created_at: number }>();
    expect(results.map(({ amount }) => amount)).toEqual([0.25]);
    const aged = results[0].created_at;

    // Usage below the hold renews it once half its lifetime has passed.
    vi.spyOn(Date, "now").mockReturnValue(
        Date.now() + (HOLD_TTL_SECONDS / 2) * 1000,
    );
    session.upstream.server.send(cachedModalityUsageEvent);
    await vi.waitFor(async () => {
        const renewed = await hold();
        expect(renewed?.amount).toBeCloseTo(0.25 + 0.0023975 * 0.75, 7);
        expect(renewed?.created_at).toBeGreaterThan(
            aged + HOLD_TTL_SECONDS / 2,
        );
    });

    await closeRealtimeSession(session);
    expect(await waitForWalletHolds(userId, [])).toEqual([]);
});

test("releases a realtime API key reservation when the session has no usage", async () => {
    const session = await openPaidRealtimeSession({
        name: "unused-budgeted-realtime-key",
        estimatedCost: 0.2,
    });

    expect(await getApiKeyBalance(session.apiKeyId)).toBeCloseTo(0.75, 8);
    await closeRealtimeSession(session);

    expect(await waitForApiKeyBalanceAbove(session.apiKeyId, 0.9)).toBeCloseTo(
        1,
        8,
    );
});

test("settles realtime usage against the API key reservation", async () => {
    const session = await openPaidRealtimeSession({
        name: "reserved-budgeted-realtime-key",
        estimatedCost: 0.2,
    });

    const forwardedEvent = nextMessage(session.client);
    session.upstream.server.send(cachedModalityUsageEvent);
    await expect(forwardedEvent).resolves.toBe(cachedModalityUsageEvent);
    await closeAndReadTelemetry(session);

    const expectedCharge = 0.0023975 * 0.75;
    expect(await waitForApiKeyBalanceAbove(session.apiKeyId, 0.9)).toBeCloseTo(
        1 - expectedCharge,
        7,
    );
});

const cachedModalityCharge = 0.0023975 * 0.75;

function responseEvent(type: "response.created" | "response.done", id: string) {
    const { response } = JSON.parse(cachedModalityUsageEvent);
    return JSON.stringify({
        type,
        response:
            type === "response.done"
                ? { ...response, id }
                : { id, status: "in_progress" },
    });
}

function nextUpstreamEvent(server: WebSocket): Promise<unknown> {
    return Promise.race([
        nextJsonMessage(server),
        nextClose(server).then(() => "closed"),
    ]);
}

function stillOpen(upstreamEvent: Promise<unknown>): Promise<unknown> {
    return Promise.race([
        upstreamEvent,
        new Promise((resolve) => setTimeout(() => resolve("open"), 50)),
    ]);
}

async function closeClient(client: WebSocket) {
    const closed = nextClose(client);
    client.close();
    await closed;
}

async function expectBilledOnce(
    session: Pick<PaidRealtimeSession, "ctx" | "upstream" | "userId">,
    charge: number,
) {
    await waitOnExecutionContext(session.ctx);
    await waitForTinybirdRequests(session.upstream);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - charge, 8);
}

test("cancels every response the client disconnects from and bills their usage", async () => {
    const session = await openPaidRealtimeSession({
        name: "realtime-disconnect-drain-key",
    });
    const { server } = session.upstream;
    const created = nextJsonMessages(session.client, 2);
    server.send(responseEvent("response.created", "resp_1"));
    // An out-of-band response (conversation: "none") runs alongside it.
    server.send(responseEvent("response.created", "resp_2"));
    await created;

    const received: unknown[] = [];
    server.addEventListener("message", ({ data }) =>
        received.push(JSON.parse(data as string)),
    );
    const upstreamClosed = nextClose(server).then(() => "closed");
    await closeClient(session.client);
    await expect(stillOpen(upstreamClosed)).resolves.toBe("open");
    expect(received).toEqual([
        { type: "response.cancel", response_id: "resp_1" },
        { type: "response.cancel", response_id: "resp_2" },
    ]);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);

    server.send(responseEvent("response.done", "resp_1"));
    await expect(stillOpen(upstreamClosed)).resolves.toBe("open");
    server.send(responseEvent("response.done", "resp_2"));
    await upstreamClosed;
    await expectBilledOnce(session, cachedModalityCharge * 2);
});

test("drains a response the client requested just before disconnecting", async () => {
    const session = await openPaidRealtimeSession({
        name: "realtime-disconnect-unacknowledged-key",
    });
    const { server } = session.upstream;
    const forwarded = nextJsonMessage(server);
    session.client.send(JSON.stringify({ type: "response.create" }));
    await forwarded;

    const upstreamClosed = nextClose(server).then(() => "closed");
    await closeClient(session.client);
    await expect(stillOpen(upstreamClosed)).resolves.toBe("open");

    const cancel = nextJsonMessage(server);
    server.send(responseEvent("response.created", "resp_1"));
    await expect(cancel).resolves.toEqual({
        type: "response.cancel",
        response_id: "resp_1",
    });
    server.send(responseEvent("response.done", "resp_1"));
    await upstreamClosed;
    await expectBilledOnce(session, cachedModalityCharge);
});

test("waits for every pending live transcription when the client disconnects", async () => {
    const { key, userId } = await createTestApiKey({
        name: "gpt-live-transcribe-drain-key",
        pollenBudget: 1,
        user: { tierBalance: 0, packBalance: 1 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-live-transcribe",
        { headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" } },
    );
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    const injectedUpdate = nextMessage(upstream.server);
    upstream.server.accept();
    await injectedUpdate;

    const committed = nextJsonMessages(client, 2);
    for (const item_id of ["i1", "i2"]) {
        upstream.server.send(
            JSON.stringify({ type: "input_audio_buffer.committed", item_id }),
        );
    }
    await committed;
    const upstreamEvent = nextUpstreamEvent(upstream.server);
    await closeClient(client);
    await expect(stillOpen(upstreamEvent)).resolves.toBe("open");

    const complete = (item_id: string) =>
        upstream.server.send(
            JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id,
                content_index: 0,
                transcript: "hello",
                usage: { type: "duration", seconds: 30 },
            }),
        );
    complete("i1");
    await expect(stillOpen(upstreamEvent)).resolves.toBe("open");
    complete("i2");
    // Drained without a response.cancel: the next thing upstream sees is close.
    await expect(upstreamEvent).resolves.toBe("closed");
    await expectBilledOnce(
        { ctx, upstream, userId },
        roundPollenLedgerAmount(0.017 * 0.75),
    );
});

test("settles once when a cancelled response never reports usage", async () => {
    const session = await openPaidRealtimeSession({
        name: "realtime-disconnect-timeout-key",
    });
    const forwarded = nextJsonMessages(session.client, 2);
    session.upstream.server.send(cachedModalityUsageEvent);
    session.upstream.server.send(responseEvent("response.created", "resp_1"));
    await forwarded;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const cancel = nextUpstreamEvent(session.upstream.server);
        session.client.close();
        await expect(cancel).resolves.toEqual({
            type: "response.cancel",
            response_id: "resp_1",
        });
        expect(disconnectedAt(session.signal)).toBeTypeOf("number");
        const upstreamClose = nextClose(session.upstream.server);
        await vi.advanceTimersByTimeAsync(14_000);
        expect(session.upstream.tinybirdRequests).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_000);
        await upstreamClose;
    } finally {
        vi.useRealTimers();
    }
    await expectBilledOnce(session, cachedModalityCharge);
});

test("a late realtime debit retries two D1 refusals within the disconnect deadline", async () => {
    let settling = false;
    const attempts: number[] = [];
    const db = {
        prepare: (query: string) => env.DB.prepare(query),
        batch: async (statements: D1PreparedStatement[]) => {
            if (settling) {
                attempts.push(Date.now());
                if (attempts.length === 1) {
                    // The first refusal arrives after six seconds in the queue.
                    await new Promise((resolve) => setTimeout(resolve, 6_000));
                }
                if (attempts.length <= 2)
                    throw new Error(
                        "D1_ERROR: D1 DB is overloaded. Too many requests queued.",
                    );
            }
            return env.DB.batch(statements);
        },
    } as unknown as D1Database;
    const session = await openPaidRealtimeSession({
        name: "realtime-late-debit",
        bindings: { ...env, DB: db },
    });
    const forwarded = nextJsonMessages(session.client, 2);
    session.upstream.server.send(cachedModalityUsageEvent);
    session.upstream.server.send(responseEvent("response.created", "pending"));
    await forwarded;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
        const cancel = nextUpstreamEvent(session.upstream.server);
        session.client.close();
        await cancel;
        const leftAt = Date.now();
        settling = true;
        // The outstanding response never reports usage. After the 15 s drain,
        // settle only the completed response.
        const closed = nextClose(session.upstream.server);
        await vi.advanceTimersByTimeAsync(15_000);
        await closed;
        await vi.advanceTimersByTimeAsync(9_000);
        expect(attempts).toHaveLength(3);
        expect(attempts[2] - leftAt).toBeLessThan(28_000);
    } finally {
        vi.useRealTimers();
    }
    await expectBilledOnce(session, cachedModalityCharge);
});

test("closes upstream at once when the client leaves between responses", async () => {
    const session = await openPaidRealtimeSession({
        name: "realtime-idle-disconnect-key",
    });
    const forwarded = nextJsonMessages(session.client, 2);
    session.upstream.server.send(responseEvent("response.created", "resp_1"));
    session.upstream.server.send(responseEvent("response.done", "resp_1"));
    await forwarded;

    const upstreamEvent = nextUpstreamEvent(session.upstream.server);
    session.client.close();
    await expect(upstreamEvent).resolves.toBe("closed");
    await expectBilledOnce(session, cachedModalityCharge);
});

test("does not retry a partially completed realtime deduction", async () => {
    const session = await openPaidRealtimeSession({
        name: "realtime-partial-deduction-key",
    });
    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                input_tokens: 135,
                output_tokens: 75,
                input_token_details: {
                    text_tokens: 100,
                    audio_tokens: 10,
                    image_tokens: 5,
                    cached_tokens: 20,
                    cached_tokens_details: {
                        text_tokens: 20,
                        audio_tokens: 0,
                        image_tokens: 0,
                    },
                },
                output_token_details: {
                    text_tokens: 50,
                    audio_tokens: 25,
                },
            },
        },
    });
    const forwardedEvent = nextMessage(session.client);
    session.upstream.server.send(usageEvent);
    await expect(forwardedEvent).resolves.toBe(usageEvent);

    await drizzle(env.DB)
        .delete(apiKeyTable)
        .where(eq(apiKeyTable.id, session.apiKeyId));
    session.client.close();
    await waitOnExecutionContext(session.ctx);

    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - 0.003553 * 0.75, 8);
    session.upstream.client.dispatchEvent(new Event("error"));
    await waitOnExecutionContext(session.ctx);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        user?.packBalance ?? 0,
        8,
    );
    await waitForTinybirdRequests(session.upstream, 1);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    const event = (await session.upstream.tinybirdRequests[0].json()) as Record<
        string,
        unknown
    >;
    expect(event.totalPrice).toBeCloseTo(0.003553 * 0.75, 8);
});

test.each(["gpt-realtime-2", "openai/gpt-realtime-2.1"] as const)(
    "bills %s cached image tokens at $0.50/M",
    async (model) => {
        const session = await openPaidRealtimeSession({
            name: `${model}-cache-realtime-key`,
            model,
        });

        for (let eventCount = 0; eventCount < 2; eventCount++) {
            const forwardedEvent = nextMessage(session.client);
            session.upstream.server.send(cachedModalityUsageEvent);
            await expect(forwardedEvent).resolves.toBe(
                cachedModalityUsageEvent,
            );
        }

        const telemetry = await closeAndReadTelemetry(session);

        const expectedCost = 0.0023975 * 2;
        const expectedCharge = expectedCost * 0.75;
        const user = await waitForPackBalanceBelow(session.userId, 1);
        expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
        expect(telemetry.resolvedModelRequested).toBe(
            "openai/gpt-realtime-2.1",
        );
        expect(telemetry.tokenCountPromptText).toBe(60);
        expect(telemetry.tokenCountPromptCached).toBe(60);
        expect(telemetry.tokenCountPromptAudio).toBe(70);
        expect(telemetry.tokenCountPromptImage).toBe(10);
        expect(telemetry.tokenCountCompletionText).toBe(40);
        expect(telemetry.tokenCountCompletionAudio).toBe(20);
        expect(telemetry.adjustmentUnits).toEqual({
            "openai.realtime.cached_image_delta.v1": 10,
        });
        const adjustmentCosts = telemetry.adjustmentCosts as Record<
            string,
            number
        >;
        expect(
            adjustmentCosts["openai.realtime.cached_image_delta.v1"],
        ).toBeCloseTo(0.000001, 12);
        expect(telemetry.totalCost).toBeCloseTo(expectedCost, 10);
        expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 10);
    },
);

test("bills mini cached audio and image tokens at their exact rates", async () => {
    const session = await openPaidRealtimeSession({
        name: "mini-cache-realtime-key",
        model: "gpt-realtime-2.1-mini",
    });

    for (let eventCount = 0; eventCount < 2; eventCount++) {
        const forwardedEvent = nextMessage(session.client);
        session.upstream.server.send(cachedModalityUsageEvent);
        await expect(forwardedEvent).resolves.toBe(cachedModalityUsageEvent);
    }

    const telemetry = await closeAndReadTelemetry(session);

    const expectedCost = 0.0006255 * 2;
    const expectedCharge = 0.00093825;
    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(telemetry.tokenCountPromptText).toBe(60);
    expect(telemetry.tokenCountPromptCached).toBe(60);
    expect(telemetry.tokenCountPromptAudio).toBe(70);
    expect(telemetry.tokenCountPromptImage).toBe(10);
    expect(telemetry.tokenCountCompletionText).toBe(40);
    expect(telemetry.tokenCountCompletionAudio).toBe(20);
    expect(telemetry.adjustmentUnits).toEqual({
        "openai.realtime.cached_audio_delta.v1": 30,
        "openai.realtime.cached_image_delta.v1": 10,
    });
    const adjustmentCosts = telemetry.adjustmentCosts as Record<string, number>;
    expect(
        adjustmentCosts["openai.realtime.cached_audio_delta.v1"],
    ).toBeCloseTo(0.0000072, 12);
    expect(
        adjustmentCosts["openai.realtime.cached_image_delta.v1"],
    ).toBeCloseTo(0.0000002, 12);
    expect(telemetry.totalCost).toBeCloseTo(expectedCost, 10);
    expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 10);
});

test("uses the cached-text rate when cache details are absent", async () => {
    const session = await openPaidRealtimeSession({
        name: "mini-missing-cache-details-key",
        model: "gpt-realtime-2.1-mini",
    });

    const warn = vi.spyOn(getLogger(["hono", "realtime"]), "warn");
    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                input_tokens: 100,
                output_tokens: 10,
                input_token_details: {
                    text_tokens: 100,
                    cached_tokens: 30,
                },
                output_token_details: { text_tokens: 10 },
            },
        },
    });
    const firstForwardedEvent = nextMessage(session.client);
    session.upstream.server.send(usageEvent);
    await expect(firstForwardedEvent).resolves.toBe(usageEvent);
    const secondForwardedEvent = nextMessage(session.client);
    session.upstream.server.send(usageEvent);
    await expect(secondForwardedEvent).resolves.toBe(usageEvent);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
        "Realtime cached token modality details are missing or incomplete; unmatched cached tokens use the cached-text rate: model={model}",
        { model: "openai/gpt-realtime-2.1-mini" },
    );

    const telemetry = await closeAndReadTelemetry(session);

    const expectedCost = 0.0000678 * 2;
    const expectedCharge = 0.00005085 * 2;
    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(telemetry.tokenCountPromptText).toBe(140);
    expect(telemetry.tokenCountPromptCached).toBe(60);
    expect(telemetry.tokenCountCompletionText).toBe(20);
    expect(telemetry.adjustmentUnits).toBeUndefined();
    expect(telemetry.totalCost).toBeCloseTo(expectedCost, 10);
    expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 10);
});

test("falls back to aggregate realtime token totals when details are absent", async () => {
    const session = await openPaidRealtimeSession({
        name: "aggregate-only-realtime-key",
    });

    session.upstream.server.send(
        JSON.stringify({
            type: "response.done",
            response: {
                usage: {
                    input_tokens: 20,
                    output_tokens: 5,
                },
            },
        }),
    );

    const telemetry = await closeAndReadTelemetry(session);

    const expectedCharge = 0.0002 * 0.75;
    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(telemetry.tokenCountPromptText).toBe(20);
    expect(telemetry.tokenCountCompletionText).toBe(5);
    expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 8);
});

test("bills partial realtime token details from aggregate remainders", async () => {
    const session = await openPaidRealtimeSession({
        name: "partial-detail-realtime-key",
    });

    session.upstream.server.send(
        JSON.stringify({
            type: "response.done",
            response: {
                usage: {
                    input_tokens: 135,
                    output_tokens: 75,
                    input_token_details: {
                        audio_tokens: 10,
                        image_tokens: 5,
                        cached_tokens: 20,
                    },
                    output_token_details: {
                        text_tokens: 50,
                        audio_tokens: 20,
                    },
                },
            },
        }),
    );

    const telemetry = await closeAndReadTelemetry(session);

    const expectedCharge = 0.003353 * 0.75;
    const user = await waitForPackBalanceBelow(session.userId, 1);
    expect(user?.packBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(telemetry.tokenCountPromptText).toBe(100);
    expect(telemetry.tokenCountPromptCached).toBe(20);
    expect(telemetry.tokenCountPromptAudio).toBe(10);
    expect(telemetry.tokenCountPromptImage).toBe(5);
    expect(telemetry.tokenCountCompletionText).toBe(55);
    expect(telemetry.tokenCountCompletionAudio).toBe(20);
    expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 8);
});

test.each([
    "https://app.example/call?key=pk_secret&token=t&api_key=a&access_token=b&apikey=c&bearerToken=d&ok=1",
    "not a url?key=pk_secret&token=t",
])(
    "omits the referrer from realtime usage telemetry (%#)",
    async (referrer) => {
        const session = await openPaidRealtimeSession({
            name: "referrer-redaction-realtime-key",
            referrer,
        });

        session.upstream.server.send(
            JSON.stringify({
                type: "response.done",
                response: { usage: { input_tokens: 1, output_tokens: 1 } },
            }),
        );

        const telemetry = await closeAndReadTelemetry(session);
        expect(telemetry).not.toHaveProperty("referrerUrl");
        expect(telemetry).not.toHaveProperty("referrerDomain");
    },
);

test("includes realtime model in OpenAI-compatible model discovery", async ({
    restrictedApiKey,
}) => {
    const publicResponse = await fetchWorker("/v1/models");
    expect(publicResponse.status).toBe(200);
    const publicBody = (await publicResponse.json()) as {
        data: { id: string; supported_endpoints?: string[] }[];
    };
    const realtimeModels = publicBody.data.filter((model) =>
        [
            "openai/gpt-realtime-2.1",
            "openai/gpt-realtime-2.1-mini",
            "openai/gpt-live-transcribe",
        ].includes(model.id),
    );
    expect(realtimeModels).toHaveLength(3);
    for (const model of realtimeModels) {
        expect(model.supported_endpoints).toContain("/v1/realtime");
    }
    expect(
        publicBody.data.find(
            (model) => model.id === "elevenlabs/scribe-v2-realtime",
        ),
    ).toMatchObject({
        supported_endpoints: ["/realtime", "/v1/realtime"],
    });

    const richResponse = await fetchWorker("/models");
    expect(richResponse.status).toBe(200);
    const richModels = (await richResponse.json()) as {
        name: string;
        publisher?: string;
        title?: string;
        description?: string;
        input_modalities?: string[];
        output_modalities?: string[];
        supported_endpoints?: string[];
        paid_only?: boolean;
        aliases?: string[];
        pricing?: Record<string, string>;
    }[];
    const scribeRealtime = richModels.find(
        (model) => model.name === "elevenlabs/scribe-v2-realtime",
    );
    expect(
        richModels.find((model) => model.name === "openai/gpt-realtime-2.1"),
    ).toMatchObject({
        aliases: ["gpt-realtime-2.1", "gpt-realtime-2"],
    });
    expect(scribeRealtime).toMatchObject({
        aliases: ["scribe-realtime"],
        publisher: "ElevenLabs",
        title: "Scribe v2 Realtime",
        input_modalities: ["audio"],
        output_modalities: ["text"],
        supported_endpoints: ["/realtime", "/v1/realtime"],
        paid_only: true,
        pricing: {
            currency: "pollen",
            promptAudioSeconds: "0.000061111111",
        },
    });
    expect(scribeRealtime?.description?.toLowerCase()).not.toContain(
        scribeRealtime?.title?.toLowerCase(),
    );
    const gptLiveTranscribe = richModels.find(
        (model) => model.name === "openai/gpt-live-transcribe",
    );
    expect(gptLiveTranscribe).toMatchObject({
        aliases: ["gpt-live-transcribe"],
        publisher: "OpenAI",
        title: "GPT Live Transcribe",
        input_modalities: ["audio"],
        output_modalities: ["text"],
        supported_endpoints: ["/realtime", "/v1/realtime"],
        paid_only: false,
        pricing: {
            currency: "pollen",
            promptAudioSeconds: "0.0002125",
        },
    });
    expect(gptLiveTranscribe?.description?.toLowerCase()).not.toContain(
        gptLiveTranscribe?.title?.toLowerCase(),
    );

    const restrictedResponse = await fetchWorker("/v1/models", {
        headers: { Authorization: `Bearer ${restrictedApiKey}` },
    });
    expect(restrictedResponse.status).toBe(200);
    const restrictedBody = (await restrictedResponse.json()) as {
        data: { id: string }[];
    };
    expect(restrictedBody.data.map((model) => model.id)).not.toContain(
        "openai/gpt-realtime-2",
    );
    expect(restrictedBody.data.map((model) => model.id)).not.toContain(
        "openai/gpt-realtime-2.1",
    );
    expect(restrictedBody.data.map((model) => model.id)).not.toContain(
        "openai/gpt-realtime-2.1-mini",
    );
    expect(restrictedBody.data.map((model) => model.id)).not.toContain(
        "elevenlabs/scribe-v2-realtime",
    );
});

test("rejects realtime access for empty model permissions", async () => {
    const { key } = await createTestApiKey({
        allowedModels: [],
        user: { packBalance: 1 },
    });
    const response = await fetchWorker("/v1/realtime?model=gpt-realtime-2", {
        headers: {
            Authorization: `Bearer ${key}`,
            Upgrade: "websocket",
        },
    });

    expect(response.status).toBe(403);
});

test("Tinybird event total equals actual wallet debit with BYOP markup and ledger rounding", async () => {
    const suffix = `rounding-test-${Date.now()}`;
    const devId = `dev-${suffix}`;
    const pkId = `pk_rounding_${suffix}`;

    const db = drizzle(env.DB);
    await db.insert(userTable).values({
        id: devId,
        email: `${devId}@test.local`,
        name: devId,
        tierBalance: 0,
        packBalance: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    await db.insert(apiKeyTable).values({
        id: pkId,
        referenceId: devId,
        name: "markup-app",
        prefix: "pk",
        key: `hashed-${pkId}`,
        enabled: true,
        metadata: JSON.stringify({ earningsEnabled: true }),
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    const session = await openPaidRealtimeSession({
        name: `byop-rounding-realtime-key-${suffix}`,
        byopClientKeyId: pkId,
    });

    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                input_tokens: 135,
                output_tokens: 75,
                input_token_details: {
                    text_tokens: 100,
                    audio_tokens: 10,
                    image_tokens: 5,
                    cached_tokens: 20,
                    cached_tokens_details: {
                        text_tokens: 20,
                        audio_tokens: 0,
                        image_tokens: 0,
                    },
                },
                output_token_details: {
                    text_tokens: 50,
                    audio_tokens: 25,
                },
            },
        },
    });

    session.upstream.server.send(usageEvent);
    const telemetry = await closeAndReadTelemetry(session);
    const userBalances = await getUserBalances(session.userId);
    const actualDebit = 1 - (userBalances?.packBalance ?? 1);

    expect(telemetry.markupRate).toBeGreaterThan(0);
    expect(telemetry.totalPrice).toBe(roundPollenLedgerAmount(actualDebit));
});

test("allows Quest-only balance for gpt-realtime-2.1-mini and deducts from Quest pollen", async () => {
    const { key, userId } = await createTestApiKey({
        name: "gpt-realtime-2-1-mini-quest-only-key",
        user: { tierBalance: 1, packBalance: 0 },
    });
    const upstream = mockRealtimeProvider();
    const { response, ctx } = await fetchWorkerWithContext(
        "/v1/realtime?model=gpt-realtime-2.1-mini",
        {
            headers: {
                Authorization: `Bearer ${key}`,
                Upgrade: "websocket",
            },
        },
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (!client) throw new Error("Expected downstream WebSocket");
    client.accept();
    upstream.server.accept();

    const usageEvent = JSON.stringify({
        type: "response.done",
        response: {
            usage: {
                input_tokens: 100,
                output_tokens: 50,
                input_token_details: { text_tokens: 100 },
                output_token_details: { text_tokens: 50 },
            },
        },
    });
    upstream.server.send(usageEvent);
    await closeAndReadTelemetry({ client, ctx, upstream });

    const balances = await getUserBalances(userId);
    const expectedCharge = roundPollenLedgerAmount(
        (100 * 0.0000006 + 50 * 0.0000024) * 0.75,
    );
    expect(balances?.tierBalance).toBeCloseTo(1 - expectedCharge, 8);
    expect(balances?.packBalance).toBe(0);
});

test.each([
    ["Quest on Azure", false],
    ["Paid on the OpenAI backup", true],
] as const)(
    "gpt-realtime-2.1-mini charges %s when both balances exist",
    async (_, fallback) => {
        // Only Paid can cover the first increase after a provider switch.
        const tierBalance = fallback ? 0.25 : 1;
        const { key, userId, id } = await createTestApiKey({
            name: "gpt-realtime-2-1-mini-quest-before-paid-key",
            pollenBudget: 1,
            user: { tierBalance, packBalance: 1 },
        });
        const upstream = mockRealtimeProvider(
            undefined,
            0,
            undefined,
            fallback,
        );
        const { response, ctx } = await fetchWorkerWithContext(
            "/v1/realtime?model=gpt-realtime-2.1-mini",
            {
                headers: {
                    Authorization: `Bearer ${key}`,
                    Upgrade: "websocket",
                },
            },
        );

        expect(response.status).toBe(101);
        const client = response.webSocket;
        if (!client) throw new Error("Expected downstream WebSocket");
        client.accept();
        upstream.server.accept();

        const usageEvent = JSON.stringify({
            type: "response.done",
            response: {
                usage: {
                    input_tokens: 100,
                    output_tokens: 50,
                    input_token_details: { text_tokens: 100 },
                    output_token_details: { text_tokens: 50 },
                },
            },
        });
        upstream.server.send(usageEvent);
        // Two audio responses push usage past the initial $0.25 reservation.
        upstream.server.send(audioUsageEvent);
        upstream.server.send(audioUsageEvent);
        const expectedCharge = roundPollenLedgerAmount(
            (100 * 0.0000006 + 50 * 0.0000024 + 20_000 * 0.00002) * 0.75,
        );
        const raised = roundPollenLedgerAmount(expectedCharge + 0.25);
        expect(await waitForWalletHolds(userId, [raised])).toEqual([raised]);
        const telemetry = await closeAndReadTelemetry({
            client,
            ctx,
            upstream,
        });
        expect(telemetry.selectedMeterSlug).toBe(
            fallback ? "v1:meter:pack" : "v1:meter:tier",
        );
        expect(
            await env.DB.prepare(
                "SELECT amount FROM quest_backup_spend",
            ).first(),
        ).toBeNull();
        expect(telemetry.totalPrice).toBeCloseTo(expectedCharge, 8);
        expect(await getApiKeyBalance(id)).toBeCloseTo(1 - expectedCharge, 8);
        const balances = await getUserBalances(userId);
        expect(balances?.tierBalance).toBeCloseTo(
            fallback ? tierBalance : tierBalance - expectedCharge,
            8,
        );
        expect(balances?.packBalance).toBeCloseTo(
            fallback ? 1 - expectedCharge : 1,
            8,
        );
        expect(await walletHoldAmounts(userId)).toEqual([]);
    },
);

const ELEVEN_SESSION_ID = "conv_test";

/** ElevenLabs' session record: 30 connected seconds and one cut-off reply. */
function elevenSessionRecord(isBurst = false, status = "done") {
    return {
        status,
        metadata: {
            charging: {
                is_burst: isBurst,
                platform_price: isBurst ? 0.08 : 0.04,
                llm_price: 0.0109,
                llm_usage: {
                    irreversible_generation: { model_usage: {} },
                    initiated_generation: {
                        model_usage: {
                            eleven_realtime_v1_max: {
                                input: { tokens: 1000 },
                                input_cache_read: { tokens: 500 },
                                input_cache_write: { tokens: 0 },
                                output_total: { tokens: 1001 },
                            },
                        },
                    },
                },
                platform_usage: {
                    category_usage: { realtime_audio: { quantity: 0.5 } },
                },
            },
        },
    };
}

const elevenCoordinator = () =>
    env.GENERATION_COORDINATOR.getByName(`realtime:${ELEVEN_SESSION_ID}`);

/** Every test uses one session ID, so its saved session must not outlive it. */
afterEach(() => elevenCoordinator().forgetRealtime());

const savedElevenSession = () =>
    runInDurableObject(elevenCoordinator(), (_coordinator, state) =>
        state.storage.get("realtime"),
    );

/** Moves the clock without waiting: returns how to move it. */
function mockClock() {
    let offset = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    return (ms: number) => {
        offset += ms;
    };
}

async function openElevenSession(
    name: string,
    lookup: () => Response,
    model = "elevenlabs/eleven-realtime-v1-max",
    remove = () => new Response(null, { status: 204 }),
    bindings = scribeTestEnv,
) {
    const calls: string[] = [];
    const session = await openPaidRealtimeSession({
        name,
        bindings,
        model,
        elevenRecord: (request) => {
            calls.push(`${request.method} ${new URL(request.url).pathname}`);
            return request.method === "DELETE" ? remove() : lookup();
        },
    });
    const sent: Record<string, unknown>[] = [];
    session.upstream.server.addEventListener("message", ({ data }) => {
        sent.push(JSON.parse(data as string));
    });
    const created = nextJsonMessage(session.client);
    session.upstream.server.send(
        JSON.stringify({
            type: "session.created",
            session: {
                id: ELEVEN_SESSION_ID,
                model: "eleven_realtime_v1_mini",
                output_modalities: ["audio"],
            },
        }),
    );
    return { ...session, calls, sent, created: await created };
}

const ELEVEN_RECORD_PATH = `/v1/convai/conversations/${ELEVEN_SESSION_ID}`;

/** Closes the session, waits for its cleanup and returns its one billing event. */
async function closeElevenSession(
    session: Awaited<ReturnType<typeof openElevenSession>>,
) {
    await closeRealtimeSession(session);
    await vi.waitFor(
        () => expect(session.upstream.tinybirdRequests).toHaveLength(1),
        5000,
    );
    await waitOnExecutionContext(session.ctx);
    return JSON.parse(
        await session.upstream.tinybirdRequests[0].text(),
    ) as Record<string, unknown>;
}

/** Closes a session and waits until its Worker has looked it up and finished. */
async function endElevenSession(
    session: Awaited<ReturnType<typeof openElevenSession>>,
) {
    const lookups = session.calls.length;
    await closeRealtimeSession(session);
    await vi.waitFor(
        () => expect(session.calls.length).toBeGreaterThan(lookups),
        5000,
    );
    await waitOnExecutionContext(session.ctx);
}

/** Closes the session while ElevenLabs has no final record of it. */
async function leaveElevenSession(
    session: Awaited<ReturnType<typeof openElevenSession>>,
) {
    await endElevenSession(session);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect(await walletHoldAmounts(session.userId)).toHaveLength(1);
    expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
}

/** The one billing event the coordinator sent; only it can read the body. */
async function coordinatorTelemetry(
    session: Awaited<ReturnType<typeof openElevenSession>>,
) {
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    return JSON.parse(
        await runInDurableObject(elevenCoordinator(), () =>
            session.upstream.tinybirdRequests[0].text(),
        ),
    ) as Record<string, unknown>;
}

const DAY_MS = 24 * 60 * 60_000;

/** Resolves once ElevenLabs received the event that starts paid time. */
const startElevenTurn = async (
    session: Awaited<ReturnType<typeof openElevenSession>>,
) => {
    session.client.send(JSON.stringify({ type: "response.create" }));
    await vi.waitFor(
        () => expect(session.sent.at(-1)?.type).toBe("response.create"),
        5000,
    );
};

test.each([
    ["mini", false, 0.0509],
    ["max", false, 0.0509],
    ["max", true, 0.0909],
])(
    "bills Eleven Realtime v1 %s (burst: %s) the total ElevenLabs reports, then deletes the session",
    async (size, isBurst, total) => {
        const model = `elevenlabs/eleven-realtime-v1-${size}`;
        let lookups = 0;
        const session = await openElevenSession(
            `eleven-realtime-${size}-${isBurst}`,
            () =>
                Response.json(
                    lookups++
                        ? elevenSessionRecord(isBurst)
                        : { status: "processing" },
                ),
            model,
        );
        expect(session.created).toMatchObject({ session: { model } });
        session.client.send(
            JSON.stringify({
                type: "session.update",
                session: { type: "realtime", model, instructions: "Be brief." },
            }),
        );
        await startElevenTurn(session);
        const upstreamModel = `eleven_realtime_v1_${size}`;
        expect(session.sent).toMatchObject([
            { type: "session.update", session: { model: upstreamModel } },
            {
                type: "session.update",
                session: { model: upstreamModel, instructions: "Be brief." },
            },
            { type: "response.create" },
        ]);

        const telemetry = await closeElevenSession(session);
        const user = await getUserBalances(session.userId);
        expect(user?.packBalance).toBeCloseTo(1 - total, 8);
        expect(telemetry).toMatchObject({
            resolvedModelRequested: model,
            modelProviderUsed: "elevenlabs",
            upstreamRequestId: ELEVEN_SESSION_ID,
            tokenCountPromptText: 1000,
            tokenCountPromptCached: 500,
            tokenCountPromptAudioSeconds: 30,
            tokenCountCompletionText: 1001,
        });
        expect(telemetry.totalCost).toBeCloseTo(total, 8);
        expect(telemetry.totalPrice).toBeCloseTo(total, 8);
        // Deleting before the record is final would bring the session back.
        expect(session.calls).toEqual([
            `GET ${ELEVEN_RECORD_PATH}`,
            `GET ${ELEVEN_RECORD_PATH}`,
            `DELETE ${ELEVEN_RECORD_PATH}`,
        ]);
    },
);

test.each([
    ["is unavailable", () => new Response("down", { status: 503 })],
    ["never becomes final", () => Response.json({ status: "processing" })],
])(
    "bills measured time and tokens after a day when the ElevenLabs record %s",
    async (reason, respond) => {
        const advance = mockClock();
        const error = vi.spyOn(getLogger(["hono"]), "error");
        let ready = false;
        const session = await openElevenSession(`eleven-${reason}`, () => {
            if (ready) return Response.json(elevenSessionRecord());
            advance(15_000);
            return respond();
        });
        await startElevenTurn(session);
        session.upstream.server.send(
            JSON.stringify({
                type: "response.done",
                response: {
                    usage: {
                        input_tokens: 1000,
                        output_tokens: 100,
                        input_token_details: { cached_tokens: 0 },
                    },
                },
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        advance(60_000);

        await leaveElevenSession(session);
        advance(DAY_MS - 5 * 60_000);
        await runDurableObjectAlarm(elevenCoordinator());
        expect(session.upstream.tinybirdRequests).toHaveLength(0);
        advance(5 * 60_000);
        await runDurableObjectAlarm(elevenCoordinator());

        const telemetry = await coordinatorTelemetry(session);
        const user = await getUserBalances(session.userId);
        const expected = 0.08 + 1000 * 0.0000018 + 100 * 0.000009;
        expect(telemetry.tokenCountPromptAudioSeconds).toBeCloseTo(60, 0);
        expect(telemetry.totalPrice).toBeCloseTo(expected, 3);
        expect(1 - (user?.packBalance ?? 0)).toBeCloseTo(
            telemetry.totalPrice as number,
            8,
        );
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining("billed from an estimate"),
            expect.objectContaining({
                session: ELEVEN_SESSION_ID,
                price: telemetry.totalPrice,
            }),
        );

        // Deleted while it is still processing, the session would come back.
        await runDurableObjectAlarm(elevenCoordinator());
        expect(session.calls).toEqual(
            Array(4).fill(`GET ${ELEVEN_RECORD_PATH}`),
        );
        expect(await savedElevenSession()).toMatchObject({
            billed: true,
            final: false,
        });

        // The record allows the deletion, but no second debit.
        ready = true;
        await runDurableObjectAlarm(elevenCoordinator());
        expect(session.calls.slice(-2)).toEqual([
            `GET ${ELEVEN_RECORD_PATH}`,
            `DELETE ${ELEVEN_RECORD_PATH}`,
        ]);
        expect(await savedElevenSession()).toBeUndefined();
        expect(session.upstream.tinybirdRequests).toHaveLength(1);
        expect(await getUserBalances(session.userId)).toEqual(user);
    },
);

test.each([
    [204, true],
    [500, false],
])(
    "tries one last deletion after a week without a final record (HTTP %i)",
    async (status, deleted) => {
        const advance = mockClock();
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const session = await openElevenSession(
            `eleven-never-final-${status}`,
            () => {
                advance(15_000);
                return Response.json({ status: "processing" });
            },
            undefined,
            () => new Response(null, { status }),
        );
        await startElevenTurn(session);
        await leaveElevenSession(session);
        const saved = (await savedElevenSession()) as SavedElevenSession;
        advance(DAY_MS);
        await runDurableObjectAlarm(elevenCoordinator());
        expect(session.calls).not.toContain(`DELETE ${ELEVEN_RECORD_PATH}`);
        error.mockClear();

        advance(6 * DAY_MS);
        await runDurableObjectAlarm(elevenCoordinator());
        expect(session.calls.at(-1)).toBe(`DELETE ${ELEVEN_RECORD_PATH}`);
        expect(error).toHaveBeenCalledWith(
            `ElevenLabs session given up after 7 days: session=${ELEVEN_SESSION_ID} request=${saved.requestId} hold=${saved.walletHold?.id} billed=true final=false deleted=${deleted}`,
        );
        expect(await savedElevenSession()).toBeUndefined();
    },
);

/** Ages every hold of the account, as if that many seconds had passed. */
const ageWalletHolds = (userId: string, seconds: number) =>
    env.DB.prepare(
        "UPDATE wallet_hold SET created_at = created_at - ? WHERE user_id = ?",
    )
        .bind(seconds, userId)
        .run();

/** Tries to set $0.25 aside elsewhere, from the wallet and then from the key. */
async function spendElsewhere(userId: string, apiKeyId: string) {
    const db = drizzle(env.DB);
    const id = crypto.randomUUID();
    const wallet = await reserveWalletHold(db, {
        id,
        userId,
        bucket: "pack",
        amount: 0.25,
    });
    await releaseWalletHold(db, userId, id);
    const { left } = (await keyBudgetLeft(db, apiKeyId)) ?? {};
    return { wallet, key: left };
}

test("keeps a pending ElevenLabs charge reserved past 20 minutes, then bills it once", async () => {
    const advance = mockClock();
    let ready = false;
    const session = await openElevenSession("eleven-pending-hold", () => {
        if (ready) return Response.json(elevenSessionRecord());
        advance(15_000);
        return new Response("not found", { status: 404 });
    });
    const { userId, apiKeyId } = session;
    await startElevenTurn(session);
    // The key can pay for this session and nothing else.
    await env.DB.batch([
        env.DB.prepare(
            "UPDATE wallet_hold SET key_amount = 0.25 WHERE user_id = ?",
        ).bind(userId),
        env.DB.prepare(
            "UPDATE apikey SET pollen_balance = 0.25 WHERE id = ?",
        ).bind(apiKeyId),
    ]);
    await leaveElevenSession(session);
    // Another request overran its own hold: raising this one would now fail.
    await env.DB.prepare("UPDATE user SET pack_balance = 0.24 WHERE id = ?")
        .bind(userId)
        .run();

    // Two checks, 15 minutes apart: without renewal the hold lapses at 20.
    for (let check = 0; check < 2; check++) {
        await ageWalletHolds(userId, 15 * 60);
        advance(15 * 60_000);
        await runDurableObjectAlarm(elevenCoordinator());
    }
    await env.DB.prepare("UPDATE user SET pack_balance = 0.25 WHERE id = ?")
        .bind(userId)
        .run();
    expect(await spendElsewhere(userId, apiKeyId)).toEqual({
        wallet: false,
        key: 0,
    });

    ready = true;
    await runDurableObjectAlarm(elevenCoordinator());
    expect((await coordinatorTelemetry(session)).totalPrice).toBeCloseTo(
        0.0509,
        8,
    );
    expect(await walletHoldAmounts(userId)).toEqual([]);
    expect((await getUserBalances(userId))?.packBalance).toBeCloseTo(
        0.25 - 0.0509,
        8,
    );
    expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(0.25 - 0.0509, 8);
});

/** Runs the session's 10 s timer by hand. */
function mockTimer() {
    let tick: (() => void) | undefined;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
        handler: () => void,
    ) => {
        tick = handler;
        return 1;
    }) as typeof setInterval);
    return () => tick?.();
}

// $0.10 pays for 37 seconds at the peak rate.
test.each(["wallet", "key budget"])(
    "keeps an idle Eleven Realtime session with $0.10 in its %s open and free",
    async (short) => {
        const advance = mockClock();
        const tick = mockTimer();
        const session = await openElevenSession(`eleven-idle-${short}`, () =>
            Response.json(elevenSessionRecord()),
        );
        const { userId, apiKeyId } = session;
        const run = (query: string, id: string) =>
            env.DB.prepare(query).bind(id).run();
        if (short === "wallet") {
            await run(
                "UPDATE user SET pack_balance = 0.1 WHERE id = ?",
                userId,
            );
            await run(
                "UPDATE wallet_hold SET amount = 0.1 WHERE user_id = ?",
                userId,
            );
        } else {
            await run(
                "UPDATE apikey SET pollen_balance = 0.1 WHERE id = ?",
                apiKeyId,
            );
            await run(
                "UPDATE wallet_hold SET key_amount = 0.1 WHERE user_id = ?",
                userId,
            );
        }
        const hold = () =>
            env.DB.prepare(
                "SELECT amount, key_amount, unixepoch() - created_at AS age FROM wallet_hold WHERE user_id = ?",
            )
                .bind(userId)
                .first<{ amount: number; key_amount: number; age: number }>();
        const opened = await hold();

        const wait = async (seconds: number) => {
            await ageWalletHolds(userId, seconds);
            advance(seconds * 1000);
            tick();
            await new Promise((resolve) => setTimeout(resolve, 5));
        };
        for (let i = 0; i < 18; i++) await wait(10);
        for (let i = 0; i < 2; i++) {
            await wait(11 * 60);
            await vi.waitFor(async () =>
                expect((await hold())?.age).toBeLessThan(60),
            );
        }
        expect(await hold()).toMatchObject({
            amount: opened?.amount,
            key_amount: opened?.key_amount,
        });
        expect(await savedElevenSession()).toBeUndefined();

        await startElevenTurn(session);
        await wait(10);
        await vi.waitFor(async () =>
            expect(await savedElevenSession()).toMatchObject({ saves: 2 }),
        );
        const { usage } = (await savedElevenSession()) as SavedElevenSession;
        expect(usage.promptAudioSeconds).toBeCloseTo(10, 0);
        const telemetry = await closeElevenSession(session);
        expect(telemetry.totalPrice).toBeCloseTo(0.0509, 8);
    },
);

test("ends an Eleven Realtime session after three failed saves in a row", async () => {
    const advance = mockClock();
    const tick = mockTimer();
    const { bindings, watchRealtime } = gatedCoordinator();
    const down = async () => {
        throw new Error("unavailable");
    };
    watchRealtime.mockImplementation(async () => {});
    const session = await openElevenSession(
        "eleven-saves-fail",
        () => Response.json(elevenSessionRecord()),
        undefined,
        undefined,
        bindings,
    );
    await startElevenTurn(session);
    const closed = nextClose(session.client);
    const save = async (works: boolean) => {
        if (!works) watchRealtime.mockImplementationOnce(down);
        const before = watchRealtime.mock.calls.length;
        advance(10_000);
        tick();
        await vi.waitFor(() =>
            expect(watchRealtime.mock.calls.length).toBeGreaterThan(before),
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
    };
    // The save that works starts the count again.
    for (const works of [false, false, true, false, false]) await save(works);
    expect(session.client.readyState).toBe(WebSocket.OPEN);
    await save(false);
    await expect(closed).resolves.toMatchObject({ code: 1011 });
    const telemetry = await closeElevenSession(session);
    expect(telemetry.totalPrice).toBeCloseTo(0.0509, 8);
});

test("saves a closed Eleven Realtime session again when its last save fails", async () => {
    const advance = mockClock();
    const { bindings, watchRealtime } = gatedCoordinator();
    watchRealtime.mockImplementation(async () => {});
    const session = await openElevenSession(
        "eleven-last-save",
        () => {
            advance(15_000);
            return new Response("not found", { status: 404 });
        },
        undefined,
        undefined,
        bindings,
    );
    await startElevenTurn(session);
    watchRealtime.mockImplementationOnce(async () => {
        throw new Error("unavailable");
    });
    await endElevenSession(session);
    expect(watchRealtime).toHaveBeenCalledTimes(3);
});

test("counts failed Eleven Realtime saves in save order, not in the order they end", async () => {
    const advance = mockClock();
    const tick = mockTimer();
    const { bindings, watchRealtime } = gatedCoordinator();
    watchRealtime.mockImplementation(async () => {});
    const session = await openElevenSession(
        "eleven-saves-order",
        () => Response.json(elevenSessionRecord()),
        undefined,
        undefined,
        bindings,
    );
    await startElevenTurn(session);
    const closed = nextClose(session.client);
    const save = async (result: Promise<void>) => {
        result.catch(() => {});
        watchRealtime.mockImplementationOnce(() => result);
        const before = watchRealtime.mock.calls.length;
        advance(10_000);
        tick();
        await vi.waitFor(() =>
            expect(watchRealtime.mock.calls.length).toBeGreaterThan(before),
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
    };
    const down = () => Promise.reject(new Error("unavailable"));
    const slow = Promise.withResolvers<void>();
    await save(slow.promise);
    await save(Promise.resolve());
    // Older than the save that worked, so it does not count.
    slow.reject(new Error("unavailable"));
    await save(down());
    await save(down());
    expect(session.client.readyState).toBe(WebSocket.OPEN);
    await save(down());
    await expect(closed).resolves.toMatchObject({ code: 1011 });
    await closeElevenSession(session);
});

// Gen stops 5 s into the first reply, so only the save before it exists.
test.each([
    ["the record", true, 0.0509],
    ["nothing it never measured", false, 0],
])(
    "bills a session that stops before its second save from %s",
    async (_name, recorded, total) => {
        const advance = mockClock();
        const error = vi.spyOn(getLogger(["hono"]), "error");
        const session = await openElevenSession(
            `eleven-early-restart-${recorded}`,
            () => {
                if (recorded) return Response.json(elevenSessionRecord());
                advance(15_000);
                return new Response("not found", { status: 404 });
            },
        );
        // Ten free minutes: this event starts no paid time.
        session.client.send(
            JSON.stringify({ type: "conversation.item.create" }),
        );
        await vi.waitFor(() => expect(session.sent).toHaveLength(2));
        advance(10 * 60_000);
        await startElevenTurn(session);
        const saved = (await savedElevenSession()) as SavedElevenSession;
        expect(saved).toMatchObject({ usage: {}, saves: 1 });
        expect(saved.elevenRealtime?.burstMinutes).toBe(0);
        expect(saved.paidSince).toBeInstanceOf(Date);
        advance(5000);

        if (!recorded) advance(DAY_MS);
        await runDurableObjectAlarm(elevenCoordinator());
        expect(await walletHoldAmounts(session.userId)).toEqual([]);
        expect(
            (await getUserBalances(session.userId))?.packBalance,
        ).toBeCloseTo(1 - total, 8);
        expect(session.upstream.tinybirdRequests).toHaveLength(
            recorded ? 1 : 0,
        );
        if (!recorded)
            expect(error).toHaveBeenCalledWith(
                expect.stringContaining("billed from an estimate"),
                expect.objectContaining({
                    hold: saved.walletHold?.id,
                    price: 0,
                }),
            );
        await endElevenSession(session);
    },
);

test("saves an Eleven Realtime reply when it completes, and never an older save over it", async () => {
    const advance = mockClock();
    const session = await openElevenSession("eleven-save-reply", () =>
        Response.json(elevenSessionRecord()),
    );
    await startElevenTurn(session);
    const first = (await savedElevenSession()) as SavedElevenSession;
    advance(5000);
    session.upstream.server.send(
        JSON.stringify({
            type: "response.done",
            response: { usage: { input_tokens: 1000, output_tokens: 100 } },
        }),
    );
    await vi.waitFor(async () =>
        expect(await savedElevenSession()).toMatchObject({
            saves: 2,
            usage: { promptTextTokens: 1000, completionTextTokens: 100 },
        }),
    );
    const { usage } = (await savedElevenSession()) as SavedElevenSession;
    expect(usage.promptAudioSeconds).toBeCloseTo(5, 0);

    await elevenCoordinator().watchRealtime(first);
    expect(await savedElevenSession()).toMatchObject({ saves: 2, usage });
    await closeElevenSession(session);
});

test.each([
    ["tokens", { input_tokens: 1000, output_tokens: 100 }, 0.0057],
    ["no usage", undefined, 0.003],
])(
    "bills a text-only Eleven Realtime reply with %s when the record is missing",
    async (_name, usage, expected) => {
        const advance = mockClock();
        const session = await openElevenSession("eleven-text-only", () => {
            advance(15_000);
            return new Response("down", { status: 503 });
        });
        session.upstream.server.send(
            JSON.stringify({
                type: "session.updated",
                session: { id: ELEVEN_SESSION_ID, output_modalities: ["text"] },
            }),
        );
        await startElevenTurn(session);
        session.upstream.server.send(
            JSON.stringify({
                type: "response.done",
                response: { usage },
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        advance(60_000);

        await leaveElevenSession(session);
        advance(DAY_MS);
        await runDurableObjectAlarm(elevenCoordinator());
        const telemetry = await coordinatorTelemetry(session);
        expect(telemetry.totalPrice).toBeCloseTo(expected, 8);
        expect(
            (await getUserBalances(session.userId))?.packBalance,
        ).toBeCloseTo(1 - expected, 8);
    },
);

// $1 covers 5 minutes at the base rate ($0.40) but not at the peak rate ($0.80)
// plus the next $0.25 the hold sets aside.
test.each([
    [true, 0.8109],
    [false, 0.4109],
])(
    "holds a silent Eleven Realtime session at the peak rate, then bills the real one (burst: %s)",
    async (isBurst, total) => {
        const advance = mockClock();
        let tick: (() => void) | undefined;
        vi.spyOn(globalThis, "setInterval").mockImplementation(((
            handler: () => void,
        ) => {
            tick = handler;
            return 1;
        }) as typeof setInterval);
        const record = elevenSessionRecord(isBurst);
        record.metadata.charging.platform_price = isBurst ? 0.8 : 0.4;
        record.metadata.charging.platform_usage.category_usage.realtime_audio.quantity = 5;
        const session = await openElevenSession(`eleven-peak-${isBurst}`, () =>
            Response.json(record),
        );
        await startElevenTurn(session);
        advance(60_000);
        tick?.();
        await vi.waitFor(async () =>
            expect(await walletHoldAmounts(session.userId)).toEqual([0.25]),
        );

        const closed = nextClose(session.client);
        advance(4 * 60_000);
        tick?.();
        await expect(closed).resolves.toMatchObject({ code: 1008 });
        const telemetry = await closeElevenSession(session);
        expect(telemetry.totalPrice).toBeCloseTo(total, 8);
        expect(
            (await getUserBalances(session.userId))?.packBalance,
        ).toBeCloseTo(1 - total, 8);
    },
);

test("charges nothing and looks nothing up for an Eleven Realtime session without input", async () => {
    const session = await openElevenSession("eleven-no-input", () =>
        Response.json(elevenSessionRecord()),
    );
    await closeRealtimeSession(session);
    expect(session.calls).toEqual([]);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
});

test("bills an Eleven Realtime session that ElevenLabs marks failed", async () => {
    const session = await openElevenSession("eleven-failed", () =>
        Response.json(elevenSessionRecord(false, "failed")),
    );
    // Clearing the buffer already starts ElevenLabs' paid time.
    session.client.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
    await vi.waitFor(() => expect(session.sent).toHaveLength(2), 4000);
    const telemetry = await closeElevenSession(session);
    expect(telemetry.totalPrice).toBeCloseTo(0.0509, 8);
});

test("charges nothing when ElevenLabs shows no session and no input started one", async () => {
    const advance = mockClock();
    const session = await openElevenSession("eleven-not-kept", () => {
        advance(8000);
        return new Response("not found", { status: 404 });
    });
    session.client.send(JSON.stringify({ type: "conversation.item.create" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await closeRealtimeSession(session);
    await vi.waitFor(
        async () => expect(await walletHoldAmounts(session.userId)).toEqual([]),
        5000,
    );
    expect(session.calls).toEqual([
        `GET ${ELEVEN_RECORD_PATH}`,
        `GET ${ELEVEN_RECORD_PATH}`,
    ]);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
});

test("bills the ElevenLabs record that follows two 404s", async () => {
    let lookups = 0;
    const session = await openElevenSession("eleven-404-first", () =>
        lookups++ < 2
            ? new Response("not found", { status: 404 })
            : Response.json(elevenSessionRecord()),
    );
    await startElevenTurn(session);
    const telemetry = await closeElevenSession(session);
    expect(telemetry.totalPrice).toBeCloseTo(0.0509, 8);
    expect(session.calls.at(-1)).toBe(`DELETE ${ELEVEN_RECORD_PATH}`);
    expect(await savedElevenSession()).toBeUndefined();
});

// A minute was measured: $0.08 at the base rate. The record says otherwise.
test.each([
    ["more, for a peak minute", true, 0.1709],
    ["less, for half a minute", false, 0.0509],
])(
    "bills a late ElevenLabs record exactly when it is %s",
    async (name, isBurst, total) => {
        const advance = mockClock();
        const record = elevenSessionRecord(isBurst);
        if (isBurst) record.metadata.charging.platform_price = 0.16;
        let ready = false;
        const session = await openElevenSession(`eleven-late ${name}`, () => {
            if (ready) return Response.json(record);
            advance(15_000);
            return new Response("not found", { status: 404 });
        });
        await startElevenTurn(session);
        advance(60_000);
        await leaveElevenSession(session);

        ready = true;
        await runDurableObjectAlarm(elevenCoordinator());
        const telemetry = await coordinatorTelemetry(session);
        expect(telemetry.totalPrice).toBeCloseTo(total, 8);
        expect(
            (await getUserBalances(session.userId))?.packBalance,
        ).toBeCloseTo(1 - total, 8);
        expect(await getApiKeyBalance(session.apiKeyId)).toBeCloseTo(
            1 - total,
            8,
        );
        expect(await walletHoldAmounts(session.userId)).toEqual([]);
        expect(session.calls.at(-1)).toBe(`DELETE ${ELEVEN_RECORD_PATH}`);
        expect(await savedElevenSession()).toBeUndefined();
    },
);

test("keeps deleting a billed ElevenLabs session for a week, then logs it", async () => {
    const advance = mockClock();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = await openElevenSession(
        "eleven-never-deleted",
        () => Response.json(elevenSessionRecord()),
        undefined,
        () => new Response(null, { status: 500 }),
    );
    await startElevenTurn(session);
    await closeElevenSession(session);
    await runDurableObjectAlarm(elevenCoordinator());
    const saved = (await savedElevenSession()) as SavedElevenSession;
    expect(saved).toMatchObject({ billed: true, final: true });

    advance(6 * DAY_MS);
    await runDurableObjectAlarm(elevenCoordinator());
    // Once billed, only the deletion is tried again.
    expect(session.calls.slice(-2)).toEqual([
        `DELETE ${ELEVEN_RECORD_PATH}`,
        `DELETE ${ELEVEN_RECORD_PATH}`,
    ]);
    expect(await savedElevenSession()).toBeDefined();
    error.mockClear();

    advance(DAY_MS + 60_000);
    await runDurableObjectAlarm(elevenCoordinator());
    expect(error).toHaveBeenCalledWith(
        `ElevenLabs session given up after 7 days: session=${ELEVEN_SESSION_ID} request=${saved.requestId} hold=${saved.walletHold?.id} billed=true final=true deleted=false`,
    );
    expect(await savedElevenSession()).toBeUndefined();
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        1 - 0.0509,
        8,
    );
});

/** Bindings whose coordinator saves only when told to. */
function gatedCoordinator() {
    const gate = Promise.withResolvers<void>();
    const watchRealtime = vi.fn(() => gate.promise);
    const bindings = {
        ...scribeTestEnv,
        GENERATION_COORDINATOR: {
            getByName: () => ({
                watchRealtime,
                forgetRealtime: async () => {},
            }),
        },
    } as unknown as typeof scribeTestEnv;
    return { bindings, gate, watchRealtime };
}

test("saves an Eleven Realtime session before ElevenLabs gets paid input", async () => {
    const { bindings, gate, watchRealtime } = gatedCoordinator();
    const session = await openElevenSession(
        "eleven-save-first",
        () => Response.json(elevenSessionRecord()),
        undefined,
        undefined,
        bindings,
    );
    for (const type of ["response.create", "input_audio_buffer.commit"])
        session.client.send(JSON.stringify({ type }));
    await vi.waitFor(() => expect(watchRealtime).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(session.sent.map(({ type }) => type)).toEqual(["session.update"]);

    gate.resolve();
    await vi.waitFor(() =>
        expect(session.sent.map(({ type }) => type)).toEqual([
            "session.update",
            "response.create",
            "input_audio_buffer.commit",
        ]),
    );
    await closeElevenSession(session);
});

test.each(["fails", "is still running when the client leaves"])(
    "sends ElevenLabs no paid input when the save %s",
    async (reason) => {
        const { bindings, gate, watchRealtime } = gatedCoordinator();
        const session = await openElevenSession(
            `eleven-save-${reason}`,
            () => Response.json(elevenSessionRecord()),
            undefined,
            undefined,
            bindings,
        );
        const closed = nextClose(session.client);
        const event = nextJsonMessage(session.client);
        session.client.send(JSON.stringify({ type: "response.create" }));
        await vi.waitFor(() => expect(watchRealtime).toHaveBeenCalledOnce());
        if (reason === "fails") {
            gate.reject(new Error("unavailable"));
            await expect(event).resolves.toMatchObject({
                type: "error",
                error: { type: "server_error" },
            });
            await expect(closed).resolves.toMatchObject({ code: 1011 });
            await closeRealtimeSession(session);
        } else {
            const left = nextClose(session.upstream.server);
            session.client.close();
            await left;
            gate.resolve();
        }
        await vi.waitFor(
            async () =>
                expect(await walletHoldAmounts(session.userId)).toEqual([]),
            5000,
        );
        expect(session.sent.map(({ type }) => type)).toEqual([
            "session.update",
        ]);
        expect(session.calls).toEqual([]);
        expect((await getUserBalances(session.userId))?.packBalance).toBe(1);
    },
);

test("retries a failed ElevenLabs deletion without billing again", async () => {
    let deletions = 0;
    const session = await openElevenSession(
        "eleven-delete-fails",
        () => Response.json(elevenSessionRecord()),
        undefined,
        () => new Response(null, { status: deletions++ < 2 ? 500 : 204 }),
    );
    await startElevenTurn(session);
    const telemetry = await closeElevenSession(session);
    expect(telemetry.totalPrice).toBeCloseTo(0.0509, 8);
    expect(await savedElevenSession()).toBeDefined();

    await runDurableObjectAlarm(elevenCoordinator());
    expect(await savedElevenSession()).toBeDefined();
    await runDurableObjectAlarm(elevenCoordinator());
    expect(await savedElevenSession()).toBeUndefined();
    expect(deletions).toBe(3);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        1 - 0.0509,
        8,
    );
});

test("bills and deletes an Eleven Realtime session its Worker never settled", async () => {
    let status = "in-progress";
    const session = await openElevenSession("eleven-restart", () =>
        Response.json(elevenSessionRecord(true, status)),
    );
    await startElevenTurn(session);
    await vi.waitFor(async () =>
        expect(await savedElevenSession()).toBeDefined(),
    );

    // Still running: nothing is billed, and it is checked again.
    await runDurableObjectAlarm(elevenCoordinator());
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect(await savedElevenSession()).toBeDefined();

    status = "done";
    await runDurableObjectAlarm(elevenCoordinator());
    expect(session.calls.at(-1)).toBe(`DELETE ${ELEVEN_RECORD_PATH}`);
    expect(await savedElevenSession()).toBeUndefined();
    expect(await walletHoldAmounts(session.userId)).toEqual([]);

    // A Worker that settles after all finds the hold gone and adds nothing.
    await closeRealtimeSession(session);
    // Two looks and one deletion by the object, then the Worker's own two.
    await vi.waitFor(() => expect(session.calls).toHaveLength(5), 5000);
    await waitOnExecutionContext(session.ctx);
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    const telemetry = await coordinatorTelemetry(session);
    expect(telemetry).toMatchObject({
        resolvedModelRequested: "elevenlabs/eleven-realtime-v1-max",
        apiKeyId: session.apiKeyId,
        upstreamRequestId: ELEVEN_SESSION_ID,
        tokenCountCompletionText: 1001,
    });
    expect(telemetry.totalPrice).toBeCloseTo(0.0909, 8);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        1 - 0.0909,
        8,
    );
    expect(await getApiKeyBalance(session.apiKeyId)).toBeCloseTo(1 - 0.0909, 8);
});

test("bills an Eleven Realtime session its exact charge later when its debit fails", async () => {
    const advance = mockClock();
    let lookups = 0;
    const session = await openElevenSession("eleven-debit-fails", () =>
        lookups++
            ? new Response("down", { status: 503 })
            : Response.json(elevenSessionRecord(true)),
    );
    await startElevenTurn(session);
    await vi.waitFor(async () =>
        expect(await savedElevenSession()).toBeDefined(),
    );
    const batch = vi
        .spyOn(env.DB, "batch")
        .mockRejectedValue(new Error("D1 is down"));
    await endElevenSession(session);
    expect(session.upstream.tinybirdRequests).toHaveLength(0);
    expect(await walletHoldAmounts(session.userId)).toEqual([0.25]);

    batch.mockRestore();
    // Late enough for an estimate, which must not replace the exact charge.
    advance(DAY_MS + 60_000);
    await runDurableObjectAlarm(elevenCoordinator());
    expect(session.upstream.tinybirdRequests).toHaveLength(1);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        1 - 0.0909,
        8,
    );
    expect(session.calls).toEqual([
        `GET ${ELEVEN_RECORD_PATH}`,
        `DELETE ${ELEVEN_RECORD_PATH}`,
    ]);
});

test("keeps the exact charge a coordinator read when its debit fails", async () => {
    const advance = mockClock();
    let ready = false;
    const session = await openElevenSession("eleven-late-debit-fails", () => {
        if (ready) return Response.json(elevenSessionRecord(true));
        advance(15_000);
        return new Response("down", { status: 503 });
    });
    await startElevenTurn(session);
    await leaveElevenSession(session);
    const measured = (await savedElevenSession()) as SavedElevenSession;

    ready = true;
    const batch = vi
        .spyOn(env.DB, "batch")
        .mockRejectedValue(new Error("D1 is down"));
    await runDurableObjectAlarm(elevenCoordinator());
    batch.mockRestore();
    ready = false;
    const lookups = session.calls.length;
    // Not even a newer save of its Worker replaces the exact charge.
    await elevenCoordinator().watchRealtime({ ...measured, saves: 99 });
    expect(await walletHoldAmounts(session.userId)).toEqual([0.25]);

    advance(DAY_MS);
    await runDurableObjectAlarm(elevenCoordinator());
    const telemetry = await coordinatorTelemetry(session);
    expect(telemetry.totalPrice).toBeCloseTo(0.0909, 8);
    expect((await getUserBalances(session.userId))?.packBalance).toBeCloseTo(
        1 - 0.0909,
        8,
    );
    expect(await walletHoldAmounts(session.userId)).toEqual([]);
    expect(session.calls.slice(lookups)).toEqual([
        `DELETE ${ELEVEN_RECORD_PATH}`,
    ]);
    expect(await savedElevenSession()).toBeUndefined();
});

test.each(["Worker", "coordinator"])(
    "still debits an exact ElevenLabs charge its %s cannot store",
    async (path) => {
        const advance = mockClock();
        const { bindings, watchRealtime } = gatedCoordinator();
        watchRealtime.mockImplementation(async () => {});
        let ready = path === "Worker";
        const session = await openElevenSession(
            `eleven-unstored-${path}`,
            () => {
                if (ready) return Response.json(elevenSessionRecord());
                advance(15_000);
                return new Response("down", { status: 503 });
            },
            undefined,
            undefined,
            path === "Worker" ? bindings : undefined,
        );
        await startElevenTurn(session);
        if (path === "Worker") {
            watchRealtime.mockRejectedValue(new Error("unavailable"));
            await closeElevenSession(session);
        } else {
            await leaveElevenSession(session);
            ready = true;
            const put = await runInDurableObject(
                elevenCoordinator(),
                (_, state) =>
                    vi
                        .spyOn(state.storage, "put")
                        .mockRejectedValueOnce(new Error("unavailable")),
            );
            await runDurableObjectAlarm(elevenCoordinator());
            expect(put).toHaveBeenCalled();
        }
        expect(session.upstream.tinybirdRequests).toHaveLength(1);
        expect(
            (await getUserBalances(session.userId))?.packBalance,
        ).toBeCloseTo(1 - 0.0509, 8);
    },
);

test.each([
    ["fails", true],
    ["works", false],
    ["fails after it went through", true],
])(
    "bills an unbilled ElevenLabs session a last time after a week: the debit %s",
    async (outcome, rejects) => {
        const advance = mockClock();
        const error = vi.spyOn(getLogger(["hono"]), "error");
        vi.spyOn(console, "error").mockImplementation(() => {});
        const session = await openElevenSession(`eleven-last-${outcome}`, () =>
            Response.json(elevenSessionRecord()),
        );
        const { userId, apiKeyId } = session;
        await startElevenTurn(session);
        const saved = (await savedElevenSession()) as SavedElevenSession;
        const debit = env.DB.batch.bind(env.DB);
        const batch = vi
            .spyOn(env.DB, "batch")
            .mockRejectedValue(new Error("D1 is down"));
        await endElevenSession(session);
        advance(6 * DAY_MS);
        await runDurableObjectAlarm(elevenCoordinator());
        expect(await walletHoldAmounts(userId)).toEqual([0.25]);

        advance(DAY_MS + 60_000);
        if (!rejects) batch.mockRestore();
        else if (outcome !== "fails")
            batch.mockImplementation(async (statements) => {
                await debit(statements);
                throw new Error("connection lost");
            });
        await runDurableObjectAlarm(elevenCoordinator());

        const charge = outcome === "fails" ? 0 : 0.0509;
        expect(await walletHoldAmounts(userId)).toEqual([]);
        expect((await getUserBalances(userId))?.packBalance).toBeCloseTo(
            1 - charge,
            8,
        );
        expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(1 - charge, 8);
        expect(session.calls.at(-1)).toBe(`DELETE ${ELEVEN_RECORD_PATH}`);
        expect(await savedElevenSession()).toBeUndefined();
        const writeOffs = error.mock.calls.filter(([message]) =>
            String(message).includes("written off"),
        );
        expect(writeOffs).toEqual(
            charge
                ? []
                : [
                      [
                          expect.stringContaining("session written off:"),
                          {
                              session: ELEVEN_SESSION_ID,
                              request: saved.requestId,
                              hold: saved.walletHold?.id,
                              unbilled: expect.closeTo(0.0509, 8),
                          },
                      ],
                  ],
        );
        // A hold that is gone does not prove payment, so the log says so.
        const unconfirmed = error.mock.calls.filter(([message]) =>
            String(message).includes("settlement unconfirmed"),
        );
        expect(unconfirmed.map((call: unknown[]) => call[1])).toEqual(
            outcome === "fails after it went through"
                ? [
                      {
                          session: ELEVEN_SESSION_ID,
                          request: saved.requestId,
                          hold: saved.walletHold?.id,
                      },
                  ]
                : [],
        );
    },
);

test("still removes a written-off ElevenLabs session when its hold cannot be released", async () => {
    const advance = mockClock();
    const error = vi.spyOn(getLogger(["hono"]), "error");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const session = await openElevenSession("eleven-no-release", () =>
        Response.json(elevenSessionRecord()),
    );
    await startElevenTurn(session);
    vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("D1 is down"));
    await endElevenSession(session);
    const prepare = env.DB.prepare.bind(env.DB);
    const release = vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
        if (/^delete from .?wallet_hold/i.test(query))
            throw new Error("D1 is down");
        return prepare(query);
    });
    advance(7 * DAY_MS + 60_000);
    await runDurableObjectAlarm(elevenCoordinator());
    release.mockRestore();
    expect(error).toHaveBeenCalledWith(
        expect.stringContaining("debit unconfirmed and hold not released"),
        expect.objectContaining({ session: ELEVEN_SESSION_ID }),
    );
    expect(await walletHoldAmounts(session.userId)).toEqual([0.25]);
    expect(await savedElevenSession()).toBeUndefined();
});

test("hides ElevenLabs' own error when it refuses an Eleven Realtime session", async () => {
    const { key, userId } = await createTestApiKey({
        name: "eleven-refused",
        user: { tierBalance: 0, packBalance: 1 },
    });
    const error = vi.spyOn(getLogger(["hono", "realtime"]), "error");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
        new URL(new Request(input, init).url).hostname === "api.elevenlabs.io"
            ? Response.json(
                  {
                      detail: {
                          code: "unauthorized",
                          message: "workspace secret-name is unpaid",
                          request_id: "7e1ea0b1",
                          status: "workspace secret-name",
                      },
                  },
                  { status: 401 },
              )
            : Response.json({ data: [] }),
    );
    const response = await fetchWorker(
        "/v1/realtime?model=elevenlabs/eleven-realtime-v1-mini",
        { headers: { Authorization: `Bearer ${key}`, Upgrade: "websocket" } },
        scribeTestEnv,
    );
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain("The realtime provider refused the connection.");
    expect(body).not.toContain("secret-name");
    expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("ElevenLabs refused a realtime session"),
        { status: 401, code: "unauthorized", request: "7e1ea0b1" },
    );
    expect(await walletHoldAmounts(userId)).toEqual([]);
});

test("refuses an Eleven Realtime event that hides a model change from the proxy", async () => {
    const session = await openElevenSession(
        "eleven-unreadable",
        () => Response.json(elevenSessionRecord()),
        "elevenlabs/eleven-realtime-v1-mini",
    );
    const closed = nextClose(session.client);
    session.client.send(
        '{"type":"session.update","x":NaN,"session":{"model":"eleven_realtime_v1_max"}}',
    );
    await expect(closed).resolves.toMatchObject({
        code: 1008,
        reason: "Expected an OpenAI Realtime JSON event.",
    });
    expect(session.sent).toHaveLength(1);
    await closeRealtimeSession(session);
});

const ELEVEN_IMAGE_ITEM = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: "data:," }],
};

test.each([
    { type: "conversation.item.create", item: ELEVEN_IMAGE_ITEM },
    { type: "response.create", response: { input: [ELEVEN_IMAGE_ITEM] } },
])(
    "closes an Eleven Realtime session that sends an image in $type",
    async (event) => {
        const session = await openElevenSession("eleven-image", () =>
            Response.json(elevenSessionRecord()),
        );
        const closed = nextClose(session.client);
        session.client.send(JSON.stringify(event));
        await expect(closed).resolves.toMatchObject({
            code: 1008,
            reason: "This realtime model does not accept image input.",
        });
        expect(session.sent.some(({ type }) => type === event.type)).toBe(
            false,
        );
        await closeRealtimeSession(session);
        expect(session.calls).toEqual([]);
        expect(session.upstream.tinybirdRequests).toHaveLength(0);
    },
);
