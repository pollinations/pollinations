import { DurableObject } from "cloudflare:workers";
import { withD1Calls } from "@shared/d1-calls.ts";
import {
    COMMUNITY_CATALOG_CACHE_KEY,
    queryCommunityModelRegistryEntries,
} from "../community-models.ts";

const RECOVERY_INTERVAL_MS = 30_000;
const SNAPSHOT_TTL_SECONDS = 90;

/** Owns cold and scheduled catalog rebuilds across Gen isolates. */
export class CommunityCatalog extends DurableObject<CloudflareBindings> {
    private retryAt = 0;
    private published: Blob | null = null;
    private pending?: Promise<Blob | null>;

    constructor(ctx: DurableObjectState, env: CloudflareBindings) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.retryAt = (await ctx.storage.get<number>("retryAt")) ?? 0;
        });
    }

    async refresh(): Promise<void> {
        await this.load();
    }

    async read(): Promise<Response | null> {
        const loading = this.load();
        const freshUntil = this.retryAt;
        const snapshot = await loading;
        // RPC streams a Response body. A serialized array would impose RPC's
        // message size limit on a fresh result that already exceeded KV's.
        return snapshot && Date.now() < freshUntil
            ? new Response(snapshot)
            : null;
    }

    private load(): Promise<Blob | null> {
        if (this.pending) return this.pending;
        const now = Date.now();
        if (now < this.retryAt) return Promise.resolve(this.published);
        this.published = null;
        this.retryAt = now + RECOVERY_INTERVAL_MS;
        this.pending = this.rebuild(now)
            .catch((error) => {
                console.error("Community model catalog refresh failed", error);
                return null;
            })
            .finally(() => {
                this.pending = undefined;
            });
        // The object owns publication even if the request that claimed it leaves.
        this.ctx.waitUntil(this.pending.then(() => {}));
        return this.pending;
    }

    private async rebuild(start: number): Promise<Blob | null> {
        // Persist admission before starting D1. Eviction or a failed write
        // cannot give independent readers another scan during this interval.
        await this.ctx.storage.put("retryAt", this.retryAt);
        const entries = await withD1Calls(
            "gen",
            this.env,
            this.ctx,
            () => ({ route_path: "community-catalog", method: "REFRESH" }),
            () => queryCommunityModelRegistryEntries(this.env.DB),
        );
        const snapshot = new Blob([JSON.stringify(entries)], {
            type: "application/json",
        });
        // A delayed scan must not renew the lifetime of an old permission set.
        // KV requires at least 60 seconds remaining on a new value.
        const expiration = Math.floor(start / 1000) + SNAPSHOT_TTL_SECONDS;
        if (expiration - Math.floor(Date.now() / 1000) < 60) {
            console.error(
                "Community model catalog exceeded its publication window",
            );
            return null;
        }
        try {
            await this.env.KV.put(
                COMMUNITY_CATALOG_CACHE_KEY,
                await snapshot.arrayBuffer(),
                { expiration },
            );
        } catch (error) {
            console.error("Community model catalog cache write failed", {
                bytes: snapshot.size,
                error,
            });
            // The current readers have a fresh D1 result. Later cold readers
            // use static models until a new snapshot can be published.
            return snapshot;
        }
        this.published = snapshot;
        // A cold reader can publish just before the cron. Both count towards
        // the freshness signal observed by infra-watch.
        await this.env.KV.put(
            "heartbeat:community-catalog",
            Date.now().toString(),
        ).catch((error) =>
            console.error(
                "Community model catalog heartbeat write failed",
                error,
            ),
        );
        return snapshot;
    }
}
