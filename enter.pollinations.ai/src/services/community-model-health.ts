import { getLogger } from "@logtape/logtape";
import {
    communityModelId,
    effectiveCommunityEndpointVisibility,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import type { ModelHealthRow } from "@shared/model-health.ts";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { fetchTinybirdRows, requireTinybirdReadToken } from "./tinybird.ts";

const log = getLogger(["enter", "community-model-health"]);
const DAY_MS = 24 * 60 * 60 * 1000;

// A public model is dead when at least this many of its eligible final calls
// in model_catalog_health (the latest 50 within seven days; caller 4xx such
// as 402 never count) all failed. Fewer calls are too little evidence.
export const NO_SUCCESS_MIN_CALLS = 20;
// The owner is warned when a model is first seen dead, after up to a week at
// 0%, and it is made private if it is still dead this long after: about two
// weeks without a success.
export const NO_SUCCESS_GRACE_MS = 7 * DAY_MS;

// The warning lives in the historical hide columns, told apart from old
// monitor and manual hides by these values.
const MARKER = { hiddenReason: "no_success", hiddenBy: "health" } as const;

type MarkerColumns = Pick<
    typeof schema.communityEndpoint.$inferSelect,
    "hiddenAt" | "hiddenReason" | "hiddenBy"
>;

/** When the no-success warning started, or null without one. */
export function noSuccessSince(row: MarkerColumns): Date | null {
    return row.hiddenBy === MARKER.hiddenBy &&
        row.hiddenReason === MARKER.hiddenReason
        ? row.hiddenAt
        : null;
}

export type NoSuccessListing = {
    id: string;
    modelId: string;
    warnedAt: Date | null;
};

export type CallSample = { ok: number; calls: number };

/** Each model's eligible calls and successes, over all its event types. */
export function callSamples(rows: ModelHealthRow[]): Map<string, CallSample> {
    const samples = new Map<string, CallSample>();
    for (const row of rows) {
        if (!row.is_rollup || !row.model) continue;
        const sample = samples.get(row.model) ?? { ok: 0, calls: 0 };
        sample.ok += row.status_2xx ?? 0;
        sample.calls += (row.status_2xx ?? 0) + (row.errors_5xx ?? 0);
        samples.set(row.model, sample);
    }
    return samples;
}

/**
 * The rule, for public proxy listings: warn a dead model, clear the warning
 * on any success, and unpublish one still dead a grace period after its
 * warning. A model without eligible calls (402-only, or no traffic) is never
 * dead, and a missing sample changes nothing.
 */
export function noSuccessActions(
    listings: NoSuccessListing[],
    samples: Map<string, CallSample>,
    now: number,
): { warn: string[]; clear: string[]; unpublish: string[] } {
    const actions = {
        warn: [] as string[],
        clear: [] as string[],
        unpublish: [] as string[],
    };
    for (const listing of listings) {
        const sample = samples.get(listing.modelId);
        const dead =
            sample !== undefined &&
            sample.ok === 0 &&
            sample.calls >= NO_SUCCESS_MIN_CALLS;
        if (!listing.warnedAt) {
            if (dead) actions.warn.push(listing.id);
        } else if (sample && sample.ok > 0) {
            actions.clear.push(listing.id);
        } else if (
            dead &&
            now - listing.warnedAt.getTime() >= NO_SUCCESS_GRACE_MS
        ) {
            actions.unpublish.push(listing.id);
        }
    }
    return actions;
}

/** Applies the rule to production listings; runs on Enter's cron. */
export async function enforceCommunityModelHealth(
    env: CloudflareBindings,
    now = Date.now(),
): Promise<void> {
    try {
        const rows = await fetchTinybirdRows<ModelHealthRow>(
            new URL(env.TINYBIRD_INGEST_URL).origin,
            "/v0/pipes/model_catalog_health.json",
            requireTinybirdReadToken(env),
            {},
        );
        const db = drizzle(env.DB, { schema });
        const table = schema.communityEndpoint;
        const candidates = await db
            .select({
                id: table.id,
                name: table.name,
                owner: schema.user.githubUsername,
                visibility: table.visibility,
                pendingVisibility: table.pendingVisibility,
                pendingAt: table.pendingAt,
                hiddenAt: table.hiddenAt,
                hiddenReason: table.hiddenReason,
                hiddenBy: table.hiddenBy,
            })
            .from(table)
            .innerJoin(schema.user, eq(table.ownerUserId, schema.user.id))
            .where(
                and(
                    eq(table.type, "proxy"),
                    isNotNull(schema.user.githubUsername),
                    or(
                        eq(table.visibility, "public"),
                        eq(table.pendingVisibility, "public"),
                    ),
                ),
            );
        const listings = candidates.flatMap((row) =>
            row.owner &&
            effectiveCommunityEndpointVisibility(
                row.visibility,
                row.pendingVisibility,
                row.pendingAt,
                now,
            ) === "public"
                ? [
                      {
                          id: row.id,
                          modelId: communityModelId(row.owner, row.name),
                          warnedAt: noSuccessSince(row),
                      },
                  ]
                : [],
        );
        const { warn, clear, unpublish } = noSuccessActions(
            listings,
            callSamples(rows),
            now,
        );
        const marked = and(
            eq(table.hiddenBy, MARKER.hiddenBy),
            eq(table.hiddenReason, MARKER.hiddenReason),
        );
        for (const id of warn)
            await db
                .update(table)
                .set({ hiddenAt: new Date(now), ...MARKER })
                .where(eq(table.id, id));
        for (const id of clear)
            await db
                .update(table)
                .set({ hiddenAt: null, hiddenReason: null, hiddenBy: null })
                .where(and(eq(table.id, id), marked));
        // As when an owner goes private: the latest queued configuration is
        // kept and the publication delay dropped. The marker stays as the
        // record of why, until the owner publishes again.
        for (const id of unpublish)
            await db
                .update(table)
                .set({
                    visibility: "private",
                    payload: sql`coalesce(${table.pendingPayload}, ${table.payload})`,
                    pendingPayload: null,
                    pendingVisibility: null,
                    pendingAt: null,
                })
                .where(and(eq(table.id, id), marked));
        if (warn.length || clear.length || unpublish.length)
            log.info(
                "COMMUNITY_NO_SUCCESS: warned={warn} cleared={clear} unpublished={unpublish}",
                { warn, clear, unpublish },
            );
    } catch (error) {
        log.error("COMMUNITY_NO_SUCCESS_FAILED: {error}", { error });
    }
}
