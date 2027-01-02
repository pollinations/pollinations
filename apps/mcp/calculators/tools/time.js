import { Cron } from "croner";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";

// Time tool design: Marcus-Mok-GH (#17857); cron evaluation: ismailbanouigu (#17975).
const timestamp = z
    .string()
    .min(1)
    .max(100)
    .regex(
        /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/,
    )
    .describe("ISO date/time; include Z or an offset for an absolute instant");
const zone = z
    .string()
    .min(1)
    .max(100)
    .describe("IANA time zone, for example Europe/Berlin");
const zones = z.array(zone).max(20);

const CRON_MONTHS = [
    "JAN",
    "FEB",
    "MAR",
    "APR",
    "MAY",
    "JUN",
    "JUL",
    "AUG",
    "SEP",
    "OCT",
    "NOV",
    "DEC",
];
const CRON_DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function cronValue(token, min, max, names, label, isDow = false) {
    if (/^\d+$/.test(token)) {
        const value = Number(token);
        if (isDow && value === 7) return 0;
        if (value < min || value > max)
            throw new Error(`${label} value out of range: ${token}`);
        return value;
    }
    const index = names?.indexOf(token.toUpperCase()) ?? -1;
    if (index < 0) throw new Error(`Invalid ${label} name: ${token}`);
    return min + index;
}

function parseCronField(raw, min, max, names, label, isDow = false) {
    const values = new Set();
    for (const part of raw.split(",")) {
        if (!part) throw new Error(`Empty ${label} field`);
        const [range, stepRaw] = part.split("/");
        if (
            stepRaw !== undefined &&
            (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1)
        )
            throw new Error(`Invalid ${label} step: ${stepRaw}`);
        const step = stepRaw === undefined ? 1 : Number(stepRaw);
        let lo,
            hi = max;
        if (range === "*" || range === "?") {
            lo = min;
        } else if (range.includes("-")) {
            const [a, b] = range.split("-");
            lo = cronValue(a, min, max, names, label, isDow);
            hi = cronValue(b, min, max, names, label, isDow);
            if (lo > hi) throw new Error(`Reversed ${label} range: ${range}`);
        } else {
            lo = cronValue(range, min, max, names, label, isDow);
            if (stepRaw === undefined) hi = lo;
        }
        for (let value = lo; value <= hi; value += step) values.add(value);
    }
    return [...values].sort((a, b) => a - b);
}

function isFullRange(values, min, max) {
    return values.length === max - min + 1 && values[0] === min;
}

function cronStep(values, min, max) {
    if (values[0] !== min || values.length < 2) return null;
    const step = values[1] - min;
    if (step < 2) return null;
    const expected = [];
    for (let v = min; v <= max; v += step) expected.push(v);
    return expected.length === values.length &&
        expected.every((v, i) => v === values[i])
        ? step
        : null;
}

function describeCronFields(fields) {
    const [minutes, hours, dom, months, dow] = fields;
    const parts = [];
    const all =
        isFullRange(minutes, 0, 59) &&
        isFullRange(hours, 0, 23) &&
        isFullRange(dom, 1, 31) &&
        isFullRange(months, 1, 12) &&
        isFullRange(dow, 0, 6);
    if (all) return "every minute";

    const minuteStep = cronStep(minutes, 0, 59);
    if (minuteStep) parts.push(`every ${minuteStep} minutes`);
    else if (!isFullRange(minutes, 0, 59))
        parts.push(`at minute ${joinCronValues(minutes)}`);

    const hourStep = cronStep(hours, 0, 23);
    if (hourStep) parts.push(`every ${hourStep} hours`);
    else if (!isFullRange(hours, 0, 23))
        parts.push(`at hour ${joinCronValues(hours, 2)}`);

    const domPart = isFullRange(dom, 1, 31)
        ? null
        : `day-of-month ${joinCronValues(dom)}`;
    const dowPart = isFullRange(dow, 0, 6)
        ? null
        : joinCronValues(dow, 0, CRON_DAYS) + " (0 = Sunday)";
    if (domPart && dowPart) parts.push(`on ${domPart} OR on ${dowPart}`);
    else if (domPart) parts.push(`on ${domPart}`);
    else if (dowPart) parts.push(`on ${dowPart}`);

    if (!isFullRange(months, 1, 12))
        parts.push(`in ${joinCronValues(months, 0, CRON_MONTHS)}`);
    return parts.join(", ");
}

function joinCronValues(values, pad = 0, names) {
    return values
        .map((v) => {
            if (names) return names[v - (names === CRON_DAYS ? 0 : 1)];
            return pad ? String(v).padStart(pad, "0") : String(v);
        })
        .join(", ");
}

function instant(time, fromZone) {
    if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(time)) {
        if (fromZone !== undefined)
            throw new Error(
                "Omit from_timezone when time already includes an offset",
            );
        return Temporal.Instant.from(time);
    }
    // Do not silently choose an instant for a skipped or repeated local time.
    return Temporal.PlainDateTime.from(time, { overflow: "reject" })
        .toZonedDateTime(fromZone ?? "UTC", { disambiguation: "reject" })
        .toInstant();
}

function views(value, timezones) {
    return {
        utc: value.toString(),
        unixMillis: value.epochMilliseconds,
        zones: Object.fromEntries(
            timezones.map((name) => [
                name,
                value.toZonedDateTimeISO(name).toString(),
            ]),
        ),
    };
}

export const timeTools = [
    [
        "time_convert",
        "Convert an instant or local date/time to IANA zones. Ambiguous or nonexistent local times are rejected; supply an explicit offset to disambiguate.",
        {
            time: timestamp,
            from_timezone: zone.optional(),
            to_timezones: zones.default(["UTC"]),
        },
        ({ time, from_timezone, to_timezones }) =>
            views(instant(time, from_timezone), to_timezones),
    ],
    [
        "time_math",
        "UTC calendar arithmetic: add/subtract units (month-end clamping), or measure the duration to an end instant. Provide exactly one of changes or end. Change values must have the same sign. A day is 24 hours, not a local DST calendar day.",
        {
            start: timestamp,
            changes: z
                .strictObject(
                    Object.fromEntries(
                        [
                            "years",
                            "months",
                            "weeks",
                            "days",
                            "hours",
                            "minutes",
                            "seconds",
                        ].map((unit) => [
                            unit,
                            z
                                .number()
                                .int()
                                .min(-100000)
                                .max(100000)
                                .optional(),
                        ]),
                    ),
                )
                .optional(),
            end: timestamp.optional(),
        },
        ({ start, changes, end }) => {
            if ((changes === undefined) === (end === undefined))
                throw new Error("Provide exactly one of changes or end");
            // The shape has no required field, and Temporal answers an empty
            // duration with "No valid fields: days,hours,microseconds,...",
            // which names units this tool does not accept.
            if (changes !== undefined && Object.keys(changes).length === 0)
                throw new Error(
                    "changes needs at least one unit, for example { days: 1 }",
                );
            const changeValues = Object.values(changes ?? {}).filter(
                (value) => value !== undefined,
            );
            if (
                changeValues.some((value) => value > 0) &&
                changeValues.some((value) => value < 0)
            )
                throw new Error("changes values must have the same sign");
            const from = instant(start).toZonedDateTimeISO("UTC");
            if (end !== undefined) {
                const to = instant(end).toZonedDateTimeISO("UTC");
                return {
                    start: from.toInstant().toString(),
                    end: to.toInstant().toString(),
                    duration: from
                        .until(to, { largestUnit: "years" })
                        .toString(),
                    totalSeconds:
                        Number(to.epochNanoseconds - from.epochNanoseconds) /
                        1e9,
                };
            }
            return {
                start: from.toInstant().toString(),
                changes,
                result: from.add(changes).toInstant().toString(),
            };
        },
    ],
    [
        "cron_explain",
        "Explain a five-field Unix cron schedule in plain English and structured fields, including next run times in an IANA zone. Day-of-month and day-of-week use cron OR semantics. Names like MON and JAN are accepted; seconds and six-field expressions are rejected.",
        {
            expression: z.string().trim().min(1).max(200),
            timezone: zone.default("UTC"),
            start: z.iso.datetime({ offset: true }).optional(),
            count: z.number().int().min(1).max(10).default(3),
        },
        ({ expression, timezone, start, count }) => {
            const raw = expression.split(/\s+/);
            if (raw.length !== 5)
                throw new Error(
                    "Expected five cron fields: minute hour day-of-month month day-of-week",
                );
            const fields = [
                parseCronField(raw[0], 0, 59, null, "minute"),
                parseCronField(raw[1], 0, 23, null, "hour"),
                parseCronField(raw[2], 1, 31, null, "day-of-month"),
                parseCronField(raw[3], 1, 12, CRON_MONTHS, "month"),
                parseCronField(raw[4], 0, 6, CRON_DAYS, "day-of-week", true),
            ];
            const from = start
                ? Temporal.Instant.from(start)
                : Temporal.Now.instant();
            from.toZonedDateTimeISO(timezone); // Validate the zone even for expressions with no future matches.
            const cron = new Cron(expression, {
                mode: "5-part",
                paused: true,
                timezone,
            });
            const dates = [];
            for (
                let next = cron.nextRun(new Date(from.epochMilliseconds));
                next && dates.length < count;
                next = cron.nextRun(next)
            )
                dates.push(next);
            return {
                expression,
                timezone,
                start: from.toString(),
                description: `${describeCronFields(fields)} in ${timezone}`,
                fields: {
                    minute: fields[0],
                    hour: fields[1],
                    day_of_month: fields[2],
                    month: fields[3],
                    day_of_week: fields[4],
                },
                dom_dow_semantics: "OR",
                next_runs: dates.map((date) =>
                    Temporal.Instant.fromEpochMilliseconds(date.getTime())
                        .toZonedDateTimeISO(timezone)
                        .toString(),
                ),
            };
        },
    ],
    [
        "next_cron_runs",
        "Evaluate a five-field Unix cron schedule in an IANA zone. Start is exclusive; day-of-month and day-of-week use cron OR semantics. Uses Croner's daylight-saving rules; inspect UTC and local run times. Returns fewer runs if no future dates match.",
        {
            expression: z.string().trim().min(1).max(200),
            timezone: zone.default("UTC"),
            start: z.iso.datetime({ offset: true }).optional(),
            count: z.number().int().min(1).max(20).default(5),
        },
        ({ expression, timezone, start, count }) => {
            const from = start
                ? Temporal.Instant.from(start)
                : Temporal.Now.instant();
            from.toZonedDateTimeISO(timezone); // Validate the zone even for expressions with no future matches.
            const cron = new Cron(expression, {
                mode: "5-part",
                paused: true,
                timezone,
            });
            // nextRuns can repeat an hourly run shifted out of a DST gap.
            // Advancing from the actual instant avoids that duplicate.
            const dates = [];
            for (
                let next = cron.nextRun(new Date(from.epochMilliseconds));
                next && dates.length < count;
                next = cron.nextRun(next)
            )
                dates.push(next);
            return {
                expression,
                timezone,
                start: from.toString(),
                runs: dates.map((date) => {
                    const value = Temporal.Instant.fromEpochMilliseconds(
                        date.getTime(),
                    );
                    return {
                        utc: value.toString(),
                        local: value.toZonedDateTimeISO(timezone).toString(),
                    };
                }),
            };
        },
    ],
];
