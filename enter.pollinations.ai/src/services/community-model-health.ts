import { getLogger } from "@logtape/logtape";
import {
    applyPendingProxyPricing,
    COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
    communityModelId,
    effectiveCommunityEndpointVisibility,
    parseListingPayload,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import type { ModelHealthRow } from "@shared/model-health.ts";
import { and, eq, isNotNull, lte, or, sql } from "drizzle-orm";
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

type Row = typeof schema.communityEndpoint.$inferSelect;

/**
 * The latest time a public listing can have become public, or changed its
 * model id. No column records it: a queued publish takes effect 3 hours
 * after pending_at, and any other publish or rename was a write, so the
 * row's last write bounds it. Other edits only make the bound later.
 */
export function publicSince(
    row: Pick<Row, "pendingVisibility" | "pendingAt" | "updatedAt">,
): Date {
    const published =
        row.pendingVisibility === "public" && row.pendingAt
            ? row.pendingAt.getTime() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS
            : 0;
    return new Date(Math.max(published, row.updatedAt.getTime()));
}

export type NoSuccessListing = {
    id: string;
    modelId: string;
    publicSince: Date;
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
 * grace period later when nothing has succeeded since and the grace window
 * itself still carried eligible failing calls. A model without eligible
 * calls (402-only, or no traffic) is never warned, and an empty grace window
 * no longer unpublishes either: without failing calls there is no evidence
 * the model is still dead. The monitor keeps probing hidden models (its
 * backoff tops out at six days), so a genuinely dead endpoint still
 * accumulates grace-window calls, while a model whose failures were
 * manufactured recovers as soon as a probe succeeds.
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
            // The whole window must be public time, or a new model's first
            // failures would start its grace period.
            if (
                sample.ok === 0 &&
                sample.calls >= NO_SUCCESS_MIN_CALLS &&
                now - listing.publicSince.getTime() >= WINDOW_MINUTES * 60_000
            )
                actions.warn.push(listing.id);
        } else if (sample.ok > 0) {
            actions.clear.push(listing.id);
        } else if (
            now - listing.warnedAt.getTime() >= NO_SUCCESS_GRACE_MS &&
            // The grace window must itself show the model still failing;
            // unpublishing a model on no evidence is not the rule's job.
            sample.calls > 0
        ) {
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
            .select({ row: table, owner: schema.user.githubUsername })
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
        const rowsById = new Map(candidates.map(({ row }) => [row.id, row]));
        const listings = candidates.flatMap(({ row, owner }) =>
            owner &&
            effectiveCommunityEndpointVisibility(
                row.visibility,
                row.pendingVisibility,
                row.pendingAt,
                now,
            ) === "public"
                ? [
                      {
                          id: row.id,
                          modelId: communityModelId(owner, row.name),
                          publicSince: publicSince(row),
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
        // Each write applies only to the row as it was read: still public,
        // with the same warning, and for the unpublish untouched since, so an
        // owner's change in between wins.
        const asRead = (id: string) => {
            const row = rowsById.get(id) as Row;
            return and(
                eq(table.id, id),
                eq(table.updatedAt, row.updatedAt),
                or(
                    eq(table.visibility, "public"),
                    and(
                        eq(table.pendingVisibility, "public"),
                        lte(
                            table.pendingAt,
                            new Date(now - COMMUNITY_ENDPOINT_CHANGE_DELAY_MS),
                        ),
                    ),
                ),
                row.hiddenAt === null
                    ? sql`${table.hiddenAt} IS NULL`
                    : eq(table.hiddenAt, row.hiddenAt),
            );
        };
        // Warnings are bookkeeping, not edits: updated_at stays the owner's.
        const keepUpdatedAt = { updatedAt: sql`updated_at` };
        for (const id of warn)
            await db
                .update(table)
                .set({ hiddenAt: new Date(now), ...MARKER, ...keepUpdatedAt })
                .where(asRead(id));
        for (const id of clear)
            await db
                .update(table)
                .set({
                    hiddenAt: null,
                    hiddenReason: null,
                    hiddenBy: null,
                    ...keepUpdatedAt,
                })
                .where(asRead(id));
        // As when a queued publish takes effect, only its pricing is applied,
        // never an older credential or fallbacks; the publish itself is
        // dropped. The warning stays as the record of why, until the owner
        // changes the model's visibility or name.
        for (const id of unpublish) {
            const row = rowsById.get(id) as Row;
            const payload = parseListingPayload("proxy", row.payload);
            if (!payload) throw new Error(`Invalid proxy payload for ${id}`);
            await db
                .update(table)
                .set({
                    visibility: "private",
                    payload: JSON.stringify(
                        applyPendingProxyPricing(
                            payload,
                            parseListingPayload("proxy", row.pendingPayload),
                        ),
                    ),
                    pendingPayload: null,
                    pendingVisibility: null,
                    pendingAt: null,
                })
                .where(asRead(id));
        }
        if (warn.length || clear.length || unpublish.length)
            log.info(
                "COMMUNITY_NO_SUCCESS: warned={warn} cleared={clear} unpublished={unpublish}",
                { warn, clear, unpublish },
            );
    } catch (error) {
        log.error("COMMUNITY_NO_SUCCESS_FAILED: {error}", { error });
    }
}
