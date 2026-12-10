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

// A public model is dead when it had at least this many eligible final calls
// over the last seven days (2xx and 5xx; caller 4xx such as 402 never count)
// and none succeeded. Fewer calls are too little evidence.
export const NO_SUCCESS_MIN_CALLS = 20;
// The owner is warned when a model is first seen dead, after a week at 0%,
// and it is made private if nothing succeeded for this long after: two weeks
// without a success.
export const NO_SUCCESS_GRACE_MS = 7 * DAY_MS;
// The window the rule reads, in minutes: model_route_health's maximum.
const WINDOW_MINUTES = 7 * 24 * 60;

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

/** Each model's final eligible calls and successes, over its event types. */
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
 * The rule, for public proxy listings, over the last seven days: warn a dead
 * model, clear the warning on any success, and unpublish a warned model a
 * grace period later when nothing has succeeded since. A model without
 * eligible calls (402-only, or no traffic) is never warned, but an empty
 * window during the grace period neither clears the warning nor delays the
 * unpublish: only a success does. Runs daily, so the window covers every day
 * of the grace period.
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
        const sample = samples.get(listing.modelId) ?? { ok: 0, calls: 0 };
        if (!listing.warnedAt) {
            if (sample.ok === 0 && sample.calls >= NO_SUCCESS_MIN_CALLS)
                actions.warn.push(listing.id);
        } else if (sample.ok > 0) {
            actions.clear.push(listing.id);
        } else if (now - listing.warnedAt.getTime() >= NO_SUCCESS_GRACE_MS) {
            actions.unpublish.push(listing.id);
        }
    }
    return actions;
}

/**
 * Applies the rule to the listings; Enter's cron runs it once a day with the
 * tick's scheduled time, so a warning and its unpublish are exactly a grace
 * period apart.
 */
export async function enforceCommunityModelHealth(
    env: CloudflareBindings,
    now = Date.now(),
): Promise<void> {
    try {
        const rows = await fetchTinybirdRows<ModelHealthRow>(
            new URL(env.TINYBIRD_INGEST_URL).origin,
            "/v0/pipes/model_route_health.json",
            requireTinybirdReadToken(env),
            { minutes: String(WINDOW_MINUTES) },
        );
        // An empty answer is a broken read, not a week without calls: with
        // it, every warned model would be unpublished.
        if (!rows.length)
            throw new Error("model_route_health returned no rows");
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
