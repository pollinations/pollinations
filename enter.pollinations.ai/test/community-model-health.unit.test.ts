import { describe, expect, test } from "vitest";
import {
    callSamples,
    NO_SUCCESS_GRACE_MS,
    NO_SUCCESS_MIN_CALLS,
    noSuccessActions,
} from "@/services/community-model-health.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const MODEL = "community/owner/model";

// One model_catalog_health rollup row: 4xx (402 included) is never in it.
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
) =>
    noSuccessActions(
        [{ id: "endpoint-1", modelId: MODEL, warnedAt }],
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

    test("too few failed calls are not enough evidence", () => {
        expect(act(null, [row(0, NO_SUCCESS_MIN_CALLS - 1)])).toEqual(none);
    });

    test("a model refused only for callers' balance (402) is never dead", () => {
        // 402s are excluded from the sample, so the pipe has no eligible calls.
        expect(act(null, [row(0, 0)])).toEqual(none);
        expect(act(null, [])).toEqual(none);
        const warnedLongAgo = new Date(NOW - 30 * DAY);
        expect(act(warnedLongAgo, [row(0, 0)])).toEqual(none);
        expect(act(warnedLongAgo, [])).toEqual(none);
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
