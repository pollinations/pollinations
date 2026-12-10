import { COMMUNITY_ENDPOINT_CHANGE_DELAY_MS } from "@shared/community-endpoints.ts";
import { describe, expect, test } from "vitest";
import {
    callSamples,
    NO_SUCCESS_GRACE_MS,
    NO_SUCCESS_MIN_CALLS,
    noSuccessActions,
    publicSince,
} from "@/services/community-model-health.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const MODEL = "community/owner/model";

// One model_route_health rollup row over seven days; its 4xx (402 included)
// are not read.
const row = (status_2xx: number, errors_5xx: number) => ({
    model: MODEL,
    event_type: "generate.text",
    is_rollup: 1,
    status_2xx,
    errors_5xx,
});
const act = (
    warnedAt: Date | null,
    rows: ReturnType<typeof row>[],
    now = NOW,
    since = new Date(NOW - 30 * DAY),
) =>
    noSuccessActions(
        [{ id: "endpoint-1", modelId: MODEL, publicSince: since, warnedAt }],
        callSamples(rows),
        now,
    );
const none = { warn: [], clear: [], unpublish: [] };

describe("community model no-success rule", () => {
    test("a dead public model is warned", () => {
        expect(act(null, [row(0, NO_SUCCESS_MIN_CALLS)])).toEqual({
            ...none,
            warn: ["endpoint-1"],
        });
    });

    test("a model public for less than the week is not warned", () => {
        const dead = [row(0, NO_SUCCESS_MIN_CALLS)];
        expect(act(null, dead, NOW, new Date(NOW - 7 * DAY + 1))).toEqual(none);
        expect(act(null, dead, NOW, new Date(NOW - 7 * DAY))).toEqual({
            ...none,
            warn: ["endpoint-1"],
        });
    });

    test("public since: a queued publish's effect, or the last write", () => {
        const updatedAt = new Date(NOW - 10 * DAY);
        const pendingAt = new Date(NOW - 8 * DAY);
        expect(
            publicSince({
                pendingVisibility: null,
                pendingAt: null,
                updatedAt,
            }),
        ).toEqual(updatedAt);
        expect(
            publicSince({ pendingVisibility: "public", pendingAt, updatedAt }),
        ).toEqual(
            new Date(pendingAt.getTime() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS),
        );
        // A rename after the publish takes effect is a later write.
        const renamedAt = new Date(NOW - DAY);
        expect(
            publicSince({
                pendingVisibility: "public",
                pendingAt,
                updatedAt: renamedAt,
            }),
        ).toEqual(renamedAt);
    });

    test("too few failed calls are not enough evidence", () => {
        expect(act(null, [row(0, NO_SUCCESS_MIN_CALLS - 1)])).toEqual(none);
    });

    test("a model refused only for callers' balance (402) is never warned", () => {
        // 402s are not eligible calls, so the model has none.
        expect(act(null, [row(0, 0)])).toEqual(none);
        expect(act(null, [])).toEqual(none);
    });

    test("an empty grace week does not unpublish: failing calls do", () => {
        const warnedAt = new Date(NOW - NO_SUCCESS_GRACE_MS);
        // Nothing eligible in the grace window — no traffic at all, or only
        // caller 402s — is not evidence that the model is still dead, so the
        // warning stays instead of unpublishing on no evidence.
        for (const rows of [[], [row(0, 0)]]) {
            expect(act(warnedAt, rows, NOW - DAY)).toEqual(none);
            expect(act(warnedAt, rows)).toEqual(none);
        }
        // Eligible failing calls during the grace period are the evidence:
        // the monitor keeps probing hidden models (backing off to six
        // days), so a genuinely dead endpoint still accumulates them.
        expect(act(warnedAt, [row(0, 3)])).toEqual({
            ...none,
            unpublish: ["endpoint-1"],
        });
    });

    test("a model still dead a grace period after its warning is unpublished", () => {
        const warnedAt = new Date(NOW - NO_SUCCESS_GRACE_MS);
        expect(act(warnedAt, [row(0, 50)])).toEqual({
            ...none,
            unpublish: ["endpoint-1"],
        });
        expect(act(warnedAt, [row(0, 50)], NOW - 1)).toEqual(none);
    });

    test("any success clears the warning", () => {
        const warnedAt = new Date(NOW - NO_SUCCESS_GRACE_MS - DAY);
        expect(act(warnedAt, [row(1, 49)])).toEqual({
            ...none,
            clear: ["endpoint-1"],
        });
    });

    test("successes on any of a model's event types count", () => {
        expect(
            act(null, [
                row(0, NO_SUCCESS_MIN_CALLS),
                { ...row(1, 0), event_type: "generate.image" },
            ]),
        ).toEqual(none);
    });
});
