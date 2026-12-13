import { DurableObject } from "cloudflare:workers";
import { withD1Calls } from "@shared/d1-calls.ts";
import {
    COMMUNITY_CATALOG_CACHE_KEY,
    type CommunityModelSnapshot,
    queryCommunityModelRegistryEntries,
    waitForCatalogRead,
} from "../community-models.ts";

const RECOVERY_INTERVAL_MS = 30_000;
const SNAPSHOT_TTL_MS = 90_000;

/** Owns cold and scheduled catalog rebuilds across Gen isolates. */
export class CommunityCatalog extends DurableObject<CloudflareBindings> {
    private retryAt = 0;
    private snapshot?: { body: Blob; expiresAt: number };
    private pending?: Promise<void>;

    constructor(ctx: DurableObjectState, env: CloudflareBindings) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            this.retryAt = (await ctx.storage.get<number>("retryAt")) ?? 0;
        });
    }

    async read(deadline: number): Promise<Response | null> {
        if (deadline <= Date.now()) return null;
        const refresh = this.refresh();
        if (!this.snapshot || this.snapshot.expiresAt <= Date.now()) {
            await waitForCatalogRead(refresh, deadline);
        }
        // Stream the bytes over RPC, including when a fresh result exceeds
        // KV's value-size limit. Each reader gets an independent body.
        return this.snapshot &&
            Math.min(this.snapshot.expiresAt, deadline) > Date.now()
            ? new Response(this.snapshot.body)
            : null;
    }

    refresh(): Promise<void> {
        if (this.pending) return this.pending;
        const now = Date.now();
        if (now < this.retryAt) return Promise.resolve();
        this.retryAt = now + RECOVERY_INTERVAL_MS;
        this.pending = this.rebuild(now)
            .catch((error) => {
                console.error("Community model catalog refresh failed", error);
            })
            .finally(() => {
                this.pending = undefined;
            });
        // Readers may leave after their wait budget; publication still belongs to the object.
        this.ctx.waitUntil(this.pending);
        return this.pending;
    }

    private async rebuild(start: number): Promise<void> {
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
        const expiresAt = start + SNAPSHOT_TTL_MS;
        if (expiresAt <= Date.now()) return;
        const snapshot: CommunityModelSnapshot = { entries, expiresAt };
        const body = new Blob([JSON.stringify(snapshot)], {
            type: "application/json",
        });
        this.snapshot = { body, expiresAt };
        try {
            // KV requires at least 60 seconds of storage. Readers enforce
            // expiresAt from scan start even if KV retains the bytes longer.
            await this.env.KV.put(
                COMMUNITY_CATALOG_CACHE_KEY,
                await body.arrayBuffer(),
                {
                    expirationTtl: SNAPSHOT_TTL_MS / 1000,
                },
            );
        } catch (error) {
            console.error("Community model catalog cache write failed", {
                bytes: body.size,
                error,
            });
            return;
        }
        if (expiresAt <= Date.now()) return;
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
    }
}
