import { gpuBackupKey } from "@shared/gpu-registry.ts";

export function validBackupOrigin(url: string) {
    return typeof url === "string" && /^https:\/\/[a-z0-9.-]+$/.test(url);
}

export function validBackupPair(primary: string, backup: string) {
    return (
        primary !== backup &&
        validBackupOrigin(primary) &&
        validBackupOrigin(backup)
    );
}

type Snapshot = {
    at: number;
    routes: Record<string, { status: number; confirmed: boolean }>;
};

// Probe the configured destinations even if a GPU stops registering. Never
// derive an outbound URL from KV, or give the monitor the backend token.
export async function checkGpuBackups(
    env: Pick<
        CloudflareBindings,
        "KV" | "GPU_BACKUP_ROUTES" | "ENVIRONMENT" | "PLN_GPU_TOKEN"
    >,
    at: number,
) {
    const key = gpuBackupKey(env.ENVIRONMENT);
    const previous = await env.KV.get<Snapshot>(key, "json");
    const pairs = Object.entries(env.GPU_BACKUP_ROUTES ?? {});
    if (!pairs.length && !Object.keys(previous?.routes ?? {}).length) return;
    if (previous && previous.at >= at) return;

    const token = env.PLN_GPU_TOKEN?.split(",")[0].trim();
    const routes: Snapshot["routes"] = {};
    await Promise.all(
        pairs.map(async ([primary, backup]) => {
            const valid =
                primary === "klein"
                    ? validBackupOrigin(backup)
                    : validBackupPair(primary, backup);
            const host = valid
                ? backup.slice("https://".length)
                : "invalid-configuration";
            let status = 0;
            if (valid && token) {
                try {
                    const response = await fetch(`${backup}/generate/health`, {
                        method: "POST",
                        headers: { "x-backend-token": token },
                        redirect: "manual",
                        signal: AbortSignal.timeout(10_000),
                    });
                    status = response.status;
                    void response.body?.cancel().catch(() => {});
                } catch {
                    // A TLS failure or timeout has no HTTP status.
                }
            }
            const last = previous?.routes[host];
            routes[host] = {
                status,
                confirmed: status !== 204 && !!last && last.status !== 204,
            };
        }),
    );
    // An empty snapshot explicitly retires the last route on rollback.
    await env.KV.put(key, JSON.stringify({ at, routes }));
}
