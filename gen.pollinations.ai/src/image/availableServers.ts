import { UpstreamError } from "@shared/error.ts";
import {
    gpuLatencyKey,
    gpuServerPrefix,
    readGpuServers,
    type GpuServerEntry as ServerEntry,
} from "@shared/gpu-registry.ts";
import debug from "debug";
import { isNetworkFailure } from "../fallback.ts";
import { cloudflare530Code } from "../utils/upstream-response.ts";

const logServer = debug("pollinations:server");

// "sana" is the pool key for the dreamshaper workers. It keeps the old name on
// purpose: /register rejects unknown types, so a worker cannot join a pool that
// only exists once this change is deployed. Keeping the key lets workers
// register first and the routing switch land on a populated pool, with no
// window where requests hit an empty one.
export const VALID_TYPES = ["flux", "zimage", "sana", "moss"] as const;
export type ServerType = (typeof VALID_TYPES)[number];

const REGISTRY_TTL_SECONDS = 240;
const REGISTRY_WRITE_THROTTLE_MS = 30_000;
// Persist a server's latest latency at most this often (KV ~1 write/sec/key).
const LATENCY_WRITE_THROTTLE_MS = 20_000;
// Latency assumed for a server with no measurement yet, so it still gets
// sampled (not starved or flooded) on cold start.
const DEFAULT_LATENCY_MS = 8000;

let serverRegistry: KVNamespace | null = null;
let registryEnvironment = "development";
let backupRoutes: Record<string, string> = {};
const recentWrites = new Map<string, number>();
const recentLatencyWrites = new Map<string, number>();

export function setServerRegistryBinding(
    binding: KVNamespace,
    environment = "development",
    routes: Record<string, string> = {},
): void {
    serverRegistry = binding;
    registryEnvironment = environment;
    backupRoutes = routes;
}

function getServerRegistry(): KVNamespace {
    if (!serverRegistry) {
        throw new Error("Image server registry is not configured");
    }
    return serverRegistry;
}

export function isValidType(type: string): type is ServerType {
    return (VALID_TYPES as readonly string[]).includes(type);
}

function prefix(type: ServerType): string {
    return gpuServerPrefix(registryEnvironment, type);
}

// Latency is stored under a separate key from the heartbeat entry so the two
// writers (registerServer heartbeats vs recordLatency samples) never touch the
// same key. That makes lastMs impossible to clobber via a stale heartbeat read.
function latencyKey(type: ServerType, hash: string): string {
    return gpuLatencyKey(registryEnvironment, type, hash);
}

async function urlHash(url: string): Promise<string> {
    const data = new TextEncoder().encode(url);
    const digest = await crypto.subtle.digest("SHA-1", data);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

// A heartbeat can report health, never authorize a destination for the GPU token.
// Recheck at dispatch so removing the binding also disables existing KV entries.
function approvedBackup(url: string, directUrl?: string) {
    return directUrl &&
        backupRoutes[url] === directUrl &&
        directUrl !== url &&
        /^https:\/\/[a-z0-9.-]+$/.test(directUrl) &&
        /^https:\/\/[a-z0-9.-]+$/.test(url)
        ? directUrl
        : undefined;
}

export const registerServer = async (
    url: string,
    type: ServerType,
    route?: { directUrl: string; tunnelHealthy: boolean },
): Promise<void> => {
    const kv = getServerRegistry();
    const key = prefix(type) + (await urlHash(url));
    const now = Date.now();
    const lastWrite = recentWrites.get(key);
    // The elected reporter sends only changes and 30s renewals. A local
    // throttle could hide a transition written through a different isolate.
    const backup = approvedBackup(url, route?.directUrl) ? route : undefined;
    if (
        !backup &&
        lastWrite !== undefined &&
        now - lastWrite < REGISTRY_WRITE_THROTTLE_MS
    ) {
        logServer(`Skipped throttled write for ${type} server`);
        return;
    }
    // Heartbeat writes only the liveness entry. Latency lives under its own key
    // (recordLatency), so this write can never wipe a server's routing weight.
    const entry: ServerEntry = { url, lastHeartbeat: now, ...backup };
    await kv.put(key, JSON.stringify(entry), {
        expirationTtl: REGISTRY_TTL_SECONDS,
    });
    recentWrites.set(key, now);
    logServer(`Registered ${type} server`);
};

export async function getRegisteredServers(
    type: ServerType,
): Promise<ServerEntry[]> {
    return readGpuServers(getServerRegistry(), registryEnvironment, type);
}

// Weighted-random pick over active servers, weighted by 1/lastMs so faster
// backends receive proportionally more traffic (a 3090 next to a 4090 gets a
// smaller share instead of an equal one). Weighted rather than always-pick-the-
// fastest to avoid herding every request onto one server between updates.
// Unmeasured servers use a neutral default so they still get sampled. Pure
// function — exported for testing.
export function chooseWeightedServer(servers: ServerEntry[]): string {
    if (servers.length === 1) return servers[0].url;
    const weights = servers.map((s) => 1 / (s.lastMs ?? DEFAULT_LATENCY_MS));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < servers.length; i++) {
        r -= weights[i];
        if (r <= 0) return servers[i].url;
    }
    return servers[servers.length - 1].url;
}

// Save the latency of the most recent successful /generate under the server's
// dedicated latency key, so chooseWeightedServer can weight toward faster
// backends. Separate key = a heartbeat can never overwrite it. Throttled to one
// write per LATENCY_WRITE_THROTTLE_MS per server (KV caps at ~1 write/sec/key).
// Best-effort: never throws into the request path.
export const recordLatency = async (
    type: ServerType,
    url: string,
    lastMs: number,
): Promise<void> => {
    if (!serverRegistry || !Number.isFinite(lastMs) || lastMs <= 0) return;
    const hash = await urlHash(url);
    const key = latencyKey(type, hash);
    const now = Date.now();
    const lastWrite = recentLatencyWrites.get(key);
    if (
        lastWrite !== undefined &&
        now - lastWrite < LATENCY_WRITE_THROTTLE_MS
    ) {
        return;
    }
    try {
        await serverRegistry.put(key, JSON.stringify(lastMs), {
            expirationTtl: REGISTRY_TTL_SECONDS,
        });
        recentLatencyWrites.set(key, now);
        logServer(`Recorded latency ${lastMs}ms for ${type}`);
    } catch {
        logServer(`Failed to record latency for ${type}`);
    }
};

// Test-only: clear in-process throttle state between cases.
export function __resetLatencyStateForTests(): void {
    recentLatencyWrites.clear();
    recentWrites.clear();
}

type ReplayableRequestInit = Omit<RequestInit, "body"> & { body?: string };

const VPC_UNAVAILABLE = "ProxyError: destination_unavailable";

async function isTunnel502(response: Response, type: ServerType | "klein") {
    if (response.status !== 502) return false;
    const { headers } = response;
    if (headers.has("cf-error-type") || headers.has("cf-error-origin"))
        return true;
    // The staging tunnel also returned an unmarked plain 502. Keep ordinary
    // backend errors readable for the caller, including other 502 responses.
    if (!headers.get("content-type")?.startsWith("text/plain")) return false;
    const message = (await response.clone().text()).trim();
    return (
        message === "error code: 502" ||
        (type === "klein" && message === VPC_UNAVAILABLE)
    );
}

// Only transport failures qualify. A malformed application response is
// still handled by the existing JSON and JPEG checks, without replay.
export async function tryGpuTunnel(
    type: ServerType | "klein",
    url: string,
    options: ReplayableRequestInit,
    send: typeof fetch = fetch,
) {
    try {
        const response = await send(url, options);
        if (response.status === 530 || (await isTunnel502(response, type))) {
            console.warn(`[${type}] Retrying via backup`, {
                gpu: new URL(url).hostname,
                status: response.status,
                code: response.headers
                    .get("cf-error-type")
                    ?.match(/^\d{3,4}$/)?.[0],
            });
            void response.body?.cancel().catch(() => {});
            return;
        }
        if (!response.ok) return response;
        // Headers can arrive before a disconnect. Finish reading inside
        // the retry boundary. Never make a second request for invalid JSON.
        return new Response(await response.arrayBuffer(), response);
    } catch (error) {
        // Workers VPC reports a disconnected private service as an exception.
        const vpcDown =
            type === "klein" &&
            error instanceof Error &&
            (error.message === VPC_UNAVAILABLE ||
                error.message === "ProxyError: destination_not_found" ||
                error.message === "HandshakeTimeoutError: handshake timeout");
        if (!vpcDown && !isNetworkFailure(error)) throw error;
        console.warn(
            `[${type}] Tunnel connection failed, retrying via backup`,
            {
                gpu: new URL(url).hostname,
            },
        );
    }
}

/**
 * Opted-in GPU workers get one same-GPU backup on tunnel failure.
 * Either route can pass a 503, Cloudflare 1033 or a known network failure
 * to the next GPU. Remove each GPU before trying either route to prevent
 * loops. The body is restricted to a string so every retry can resend it.
 * The caller validates the full image before recording the selected server's
 * latency; headers alone do not establish successful delivery.
 *
 * Do not add AbortSignal.timeout() here without production Workerd validation:
 * a timeout signal previously broke every pool request despite passing locally.
 */
export const fetchFromWeightedServer = async (
    type: ServerType = "flux",
    options: ReplayableRequestInit,
): Promise<{
    response: Response;
    serverUrl: string;
    routeUrl: string;
    startedAt: number;
}> => {
    const remainingServers = await getRegisteredServers(type);
    if (remainingServers.length === 0) {
        throw UpstreamError.fromProvider(503, {
            message: `No active ${type} servers available`,
        });
    }

    while (true) {
        const serverUrl = chooseWeightedServer(remainingServers);
        const selectedIndex = remainingServers.findIndex(
            (server) => server.url === serverUrl,
        );
        const [server] = remainingServers.splice(selectedIndex, 1);
        const backup = approvedBackup(serverUrl, server.directUrl);
        const startedAt = Date.now();
        let routeUrl = serverUrl;
        let response: Response;
        try {
            if (backup) {
                const init = { ...options, redirect: "manual" as const };
                const primary =
                    server.tunnelHealthy === false
                        ? undefined
                        : await tryGpuTunnel(
                              type,
                              `${serverUrl}/generate`,
                              init,
                          );
                if (primary) {
                    response = primary;
                } else {
                    routeUrl = backup;
                    console.info(`[${type}] GPU route`, {
                        gpu: new URL(serverUrl).hostname,
                        route: "direct",
                    });
                    response = await fetch(`${backup}/generate`, init);
                }
            } else {
                response = await fetch(`${serverUrl}/generate`, options);
            }
        } catch (error) {
            if (!isNetworkFailure(error)) {
                throw error;
            }
            if (remainingServers.length === 0) {
                throw new UpstreamError(502, {
                    message: "Image backend request failed",
                    requestUrl: new URL(`${routeUrl}/generate`),
                    cause: error,
                });
            }
            console.warn(
                `[${type}] Network failure, retrying another pool worker`,
            );
            continue;
        }
        if (response.ok) {
            return { response, serverUrl, routeUrl, startedAt };
        }

        let errorBody = "";
        try {
            errorBody = await response.text();
        } catch {
            errorBody = "Could not read error response body";
        }

        const error = UpstreamError.fromProvider(response.status, {
            message: `Image backend rejected request with status ${response.status}`,
            responseBody: errorBody,
            requestUrl: new URL(`${routeUrl}/generate`),
        });

        // Queue-full and Cloudflare's disconnected-tunnel error never reached
        // inference. Retry another worker; other 5xx may have started generation.
        const code = cloudflare530Code(error);
        const tunnelDisconnected = code === "1033";
        const failure =
            response.status === 530
                ? `530 host=${error.requestUrl?.hostname} cloudflare=${code ?? "unknown"}`
                : response.status;
        if (
            (response.status !== 503 && !tunnelDisconnected) ||
            remainingServers.length === 0
        ) {
            console.error(`[${type}] Pool worker returned ${failure}`);
            throw error;
        }

        console.warn(
            `[${type}] Pool worker returned ${failure}, retrying another worker`,
        );
    }
};
