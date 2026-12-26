import type { Env } from "./env.ts";

type Row = Record<string, string | number | boolean | null>;
type CachedResult = { data: Row[]; fetchedAt: number };
export type TinybirdResult =
    | (CachedResult & { reused: boolean })
    | { status: number; error: string; requestId?: string };

export function createTinybirdQueue(
    env: Pick<Env["Bindings"], "TINYBIRD_INGEST_URL" | "TINYBIRD_READ_TOKEN">,
) {
    const origin = new URL(env.TINYBIRD_INGEST_URL).origin;
    const recent = new Map<string, CachedResult>();
    let tail = Promise.resolve();

    async function read(path: string): Promise<TinybirdResult> {
        // Another location may have missed KV while this request waited.
        for (const [key, entry] of recent) {
            if (Date.now() - entry.fetchedAt >= 60_000) recent.delete(key);
        }
        const saved = recent.get(path);
        if (saved) return { ...saved, reused: true };

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
            const res = await fetch(`${origin}/v0/pipes/${path}`, {
                headers: { Authorization: `Bearer ${env.TINYBIRD_READ_TOKEN}` },
                signal: controller.signal,
            });
            if (!res.ok) {
                // Keep recognizable reasons without forwarding arbitrary SQL or credentials.
                const body = await res.text();
                const reason = body.match(
                    /too many (?:requests|simultaneous queries|concurrent queries)|(?:rate|memory|v?cpu|concurrency|time) limit(?: exceeded| reached)?|timeout exceeded|permission denied|unauthorized|forbidden|not found/i,
                )?.[0];
                const id = res.headers.get("X-Request-ID");
                return {
                    status: res.status,
                    error: reason ?? `Tinybird HTTP ${res.status}`,
                    requestId: id && /^[\w-]{1,80}$/.test(id) ? id : undefined,
                };
            }
            const { data } = (await res.json()) as { data: Row[] };
            if (!Array.isArray(data)) throw new Error("Missing Tinybird data");
            const entry = { data, fetchedAt: Date.now() };
            recent.set(path, entry);
            return { ...entry, reused: false };
        } catch (error) {
            if (controller.signal.aborted) throw error;
            return { status: 0, error: "Tinybird network or response error" };
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        query(path: string) {
            // Durable Object calls can interleave while fetch or body reads await I/O.
            const result = tail.then(() => read(path));
            tail = result.then(
                () => {},
                () => {},
            );
            return result;
        },
    };
}
