import { currentWeekStart } from "./format";

const DAY_MS = 86_400_000;

function addDays(date, days) {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
        .toISOString()
        .slice(0, 10);
}

function mondayOf(date) {
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();
    return addDays(date, -((day + 6) % 7));
}

/**
 * One row per week with a boundary snapshot. The week closes at the next Monday's
 * snapshot, or the latest one for the current week; growth also needs that
 * week's own Monday. Net changes between observed totals, not reconstructed
 * events; a missing boundary leaves `start` or `end` undefined.
 */
function snapshotWeeks(snapshots, currentMonday) {
    const byDate = new Map(snapshots.map((row) => [row.date, row]));
    const latest = snapshots.at(-1);
    const weeks = new Set(snapshots.map((row) => mondayOf(row.date)));
    return [...weeks]
        .map((week) => ({
            week,
            start: byDate.get(week),
            end:
                byDate.get(addDays(week, 7)) ??
                (week === currentMonday ? latest : undefined),
        }))
        .filter(({ start, end }) => start || end);
}

const growth = (start, end, key) =>
    start && end ? end[key] - start[key] : null;

export function buildStarWeeks(snapshots, currentMonday = currentWeekStart()) {
    return snapshotWeeks(snapshots, currentMonday).map(
        ({ week, start, end }) => ({
            week,
            githubStars: end?.stars,
            githubStarGrowth: growth(start, end, "stars"),
        }),
    );
}

export function buildDiscordWeeks(
    snapshots,
    currentMonday = currentWeekStart(),
) {
    return snapshotWeeks(snapshots, currentMonday).map(
        ({ week, start, end }) => ({
            week,
            discordMembers: end?.members,
            discordMemberGrowth: growth(start, end, "members"),
            discordOnline: end?.online,
        }),
    );
}
