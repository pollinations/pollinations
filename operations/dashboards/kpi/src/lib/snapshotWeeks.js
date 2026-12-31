import { currentWeekStart } from "./format";

const DAY_MS = 86_400_000;

/**
 * Pairs each Monday snapshot with the next Monday's, or with the latest
 * snapshot for the current week. Net changes between observed totals, not
 * reconstructed events; a missing boundary leaves `end` undefined.
 */
function snapshotWeeks(snapshots, currentMonday) {
    const byDate = new Map(snapshots.map((row) => [row.date, row]));
    const latest = snapshots.at(-1);
    return snapshots
        .filter((row) => new Date(`${row.date}T00:00:00Z`).getUTCDay() === 1)
        .map((start) => {
            const nextMonday = new Date(
                Date.parse(`${start.date}T00:00:00Z`) + 7 * DAY_MS,
            )
                .toISOString()
                .slice(0, 10);
            const end =
                start.date === currentMonday ? latest : byDate.get(nextMonday);
            return { week: start.date, start, end };
        });
}

export function buildStarWeeks(snapshots, currentMonday = currentWeekStart()) {
    return snapshotWeeks(snapshots, currentMonday).map(
        ({ week, start, end }) => ({
            week,
            githubStars: end?.stars,
            githubStarGrowth: end ? end.stars - start.stars : null,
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
            discordMemberGrowth: end ? end.members - start.members : null,
            discordOnline: end?.online,
        }),
    );
}
