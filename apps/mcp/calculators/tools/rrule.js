import { Temporal } from "temporal-polyfill";
import { z } from "zod";

const ISO_TIMESTAMP_RE =
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

const COMPACT_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const COMPACT_LOCAL_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/;
const COMPACT_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;

const WEEKDAYS = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };
const ALLOWED_FREQS = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const ALLOWED_KEYS = new Set([
    "FREQ",
    "INTERVAL",
    "COUNT",
    "UNTIL",
    "BYDAY",
    "BYMONTHDAY",
    "BYMONTH",
    "WKST",
]);

const MAX_PERIODS = 100_000;
const MAX_HORIZON_YEARS = 400;

const timestamp = z
    .string()
    .min(1)
    .max(100)
    .regex(ISO_TIMESTAMP_RE)
    .describe(
        "ISO date or date/time; include Z or an offset for an absolute instant, or omit for local wall-clock time in timezone",
    );

const zone = z
    .string()
    .min(1)
    .max(100)
    .describe("IANA time zone, for example Europe/Berlin");

function parseZonedStart(dtstart, timezone) {
    if (OFFSET_RE.test(dtstart)) {
        return Temporal.Instant.from(dtstart).toZonedDateTimeISO(timezone);
    }
    return Temporal.PlainDateTime.from(dtstart, {
        overflow: "reject",
    }).toZonedDateTime(timezone, { disambiguation: "compatible" });
}

function parseInstantInZone(value, timezone) {
    if (OFFSET_RE.test(value)) {
        return Temporal.Instant.from(value);
    }
    return Temporal.PlainDateTime.from(value, { overflow: "reject" })
        .toZonedDateTime(timezone, { disambiguation: "compatible" })
        .toInstant();
}

function endOfLocalDayInstant(date, timezone) {
    return Temporal.PlainDateTime.from({
        year: date.year,
        month: date.month,
        day: date.day,
        hour: 23,
        minute: 59,
        second: 59,
        millisecond: 999,
        microsecond: 999,
        nanosecond: 999,
    })
        .toZonedDateTime(timezone, { disambiguation: "compatible" })
        .toInstant();
}

function parseUntil(raw, timezone) {
    let match = COMPACT_UTC_RE.exec(raw);
    if (match) {
        const [, y, m, d, hh, mm, ss] = match;
        const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}`;
        Temporal.PlainDateTime.from(iso, { overflow: "reject" });
        return Temporal.Instant.from(`${iso}Z`);
    }
    match = COMPACT_LOCAL_RE.exec(raw);
    if (match) {
        const [, y, m, d, hh, mm, ss] = match;
        return Temporal.PlainDateTime.from(`${y}-${m}-${d}T${hh}:${mm}:${ss}`, {
            overflow: "reject",
        })
            .toZonedDateTime(timezone, { disambiguation: "compatible" })
            .toInstant();
    }
    match = COMPACT_DATE_RE.exec(raw);
    if (match) {
        const [, y, m, d] = match;
        const date = Temporal.PlainDate.from(`${y}-${m}-${d}`, {
            overflow: "reject",
        });
        return endOfLocalDayInstant(date, timezone);
    }
    if (DATE_ONLY_RE.test(raw)) {
        const date = Temporal.PlainDate.from(raw, { overflow: "reject" });
        return endOfLocalDayInstant(date, timezone);
    }
    if (ISO_TIMESTAMP_RE.test(raw)) {
        return parseInstantInZone(raw, timezone);
    }
    throw new Error(`Invalid UNTIL value: ${raw}`);
}

function parseIntStrict(raw, label, min, max) {
    if (!/^[+-]?\d+$/.test(raw)) {
        throw new Error(`Invalid ${label} value: ${raw}`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
        throw new Error(
            `${label} value ${raw} out of allowed range (${min}..${max})`,
        );
    }
    return n;
}

function parseRRule(input, timezone) {
    const body = input.replace(/^RRULE:/i, "").trim();
    if (!body) throw new Error("RRULE cannot be empty");

    const parts = new Map();
    for (const segment of body.split(";")) {
        const eq = segment.indexOf("=");
        if (eq <= 0 || eq === segment.length - 1) {
            throw new Error(`Malformed RRULE part: "${segment}"`);
        }
        const key = segment.slice(0, eq).toUpperCase();
        const value = segment.slice(eq + 1).toUpperCase();
        if (!ALLOWED_KEYS.has(key)) {
            throw new Error(`Unsupported RRULE part: ${key}`);
        }
        if (parts.has(key)) {
            throw new Error(`Duplicate RRULE part: ${key}`);
        }
        parts.set(key, value);
    }

    const freq = parts.get("FREQ");
    if (!freq) throw new Error("RRULE requires FREQ");
    if (!ALLOWED_FREQS.has(freq)) {
        throw new Error(
            `Unsupported FREQ "${freq}"; supported values are DAILY, WEEKLY, MONTHLY, YEARLY`,
        );
    }

    const interval = parts.has("INTERVAL")
        ? parseIntStrict(parts.get("INTERVAL"), "INTERVAL", 1, 1000)
        : 1;

    if (parts.has("COUNT") && parts.has("UNTIL")) {
        throw new Error("RRULE cannot specify both COUNT and UNTIL");
    }

    const count = parts.has("COUNT")
        ? parseIntStrict(parts.get("COUNT"), "COUNT", 1, 100_000)
        : null;

    const until = parts.has("UNTIL")
        ? parseUntil(parts.get("UNTIL"), timezone)
        : null;

    let wkst = WEEKDAYS.MO;
    if (parts.has("WKST")) {
        const w = WEEKDAYS[parts.get("WKST")];
        if (!w) throw new Error(`Invalid WKST value: ${parts.get("WKST")}`);
        wkst = w;
    }

    let byMonth = null;
    if (parts.has("BYMONTH")) {
        const months = new Set();
        for (const token of parts.get("BYMONTH").split(",")) {
            if (!/^\d+$/.test(token)) {
                throw new Error(`Invalid BYMONTH value: ${token}`);
            }
            months.add(parseIntStrict(token, "BYMONTH", 1, 12));
        }
        byMonth = [...months].sort((a, b) => a - b);
    }

    let byMonthDay = null;
    if (parts.has("BYMONTHDAY")) {
        const days = new Set();
        for (const token of parts.get("BYMONTHDAY").split(",")) {
            const d = parseIntStrict(token, "BYMONTHDAY", -31, 31);
            if (d === 0) throw new Error("BYMONTHDAY cannot be 0");
            days.add(d);
        }
        byMonthDay = [...days];
    }

    let byDay = null;
    if (parts.has("BYDAY")) {
        byDay = [];
        for (const token of parts.get("BYDAY").split(",")) {
            const match = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(token);
            if (!match) throw new Error(`Invalid BYDAY value: ${token}`);
            const [, rawOrd, code] = match;
            let ord = null;
            if (rawOrd !== undefined) {
                if (freq !== "MONTHLY" && freq !== "YEARLY") {
                    throw new Error(
                        `BYDAY ordinal "${token}" is only allowed with MONTHLY or YEARLY frequency`,
                    );
                }
                const limit = freq === "MONTHLY" ? 5 : 53;
                ord = parseIntStrict(rawOrd, "BYDAY ordinal", -limit, limit);
                if (ord === 0) throw new Error("BYDAY ordinal cannot be 0");
            }
            byDay.push({ ord, dow: WEEKDAYS[code] });
        }
    }

    return { freq, interval, count, until, wkst, byMonth, byMonthDay, byDay };
}

function resolveMonthDays(daysInMonth, byMonthDay) {
    const result = new Set();
    for (const d of byMonthDay) {
        const resolved = d > 0 ? d : daysInMonth + 1 + d;
        if (resolved >= 1 && resolved <= daysInMonth) result.add(resolved);
    }
    return [...result].sort((a, b) => a - b);
}

function resolveByDayInMonth(year, month, byDay) {
    const first = Temporal.PlainDate.from({ year, month, day: 1 });
    const daysInMonth = first.daysInMonth;
    const firstDow = first.dayOfWeek;
    const result = new Set();

    for (const { ord, dow } of byDay) {
        const matches = [];
        for (
            let day = 1 + ((dow - firstDow + 7) % 7);
            day <= daysInMonth;
            day += 7
        ) {
            matches.push(day);
        }
        if (ord === null) {
            for (const day of matches) result.add(day);
        } else if (ord > 0) {
            if (ord <= matches.length) result.add(matches[ord - 1]);
        } else {
            const idx = matches.length + ord;
            if (idx >= 0) result.add(matches[idx]);
        }
    }
    return [...result].sort((a, b) => a - b);
}

function resolveByDayInYear(year, byDay) {
    const jan1 = Temporal.PlainDate.from({ year, month: 1, day: 1 });
    const daysInYear = jan1.daysInYear;
    const firstDow = jan1.dayOfWeek;
    const offsets = new Set();

    for (const { ord, dow } of byDay) {
        const matches = [];
        for (
            let offset = (dow - firstDow + 7) % 7;
            offset < daysInYear;
            offset += 7
        ) {
            matches.push(offset);
        }
        if (ord === null) {
            for (const offset of matches) offsets.add(offset);
        } else if (ord > 0) {
            if (ord <= matches.length) offsets.add(matches[ord - 1]);
        } else {
            const idx = matches.length + ord;
            if (idx >= 0) offsets.add(matches[idx]);
        }
    }
    return [...offsets]
        .sort((a, b) => a - b)
        .map((offset) => jan1.add({ days: offset }));
}

function intersectSorted(a, b) {
    const setB = new Set(b);
    return a.filter((x) => setB.has(x));
}

function monthCandidateDays(year, month, defaultDay, byMonthDay, byDay) {
    const daysInMonth = Temporal.PlainDate.from({
        year,
        month,
        day: 1,
    }).daysInMonth;
    if (byMonthDay && byDay) {
        return intersectSorted(
            resolveMonthDays(daysInMonth, byMonthDay),
            resolveByDayInMonth(year, month, byDay),
        );
    }
    if (byMonthDay) return resolveMonthDays(daysInMonth, byMonthDay);
    if (byDay) return resolveByDayInMonth(year, month, byDay);
    return defaultDay <= daysInMonth ? [defaultDay] : [];
}

function matchesMonthDay(date, byMonthDay) {
    const dim = date.daysInMonth;
    for (const d of byMonthDay) {
        if ((d > 0 ? d : dim + 1 + d) === date.day) return true;
    }
    return false;
}

function periodCandidates(rule, startDate, periodIndex, week0Start, startYm) {
    const { freq, interval, wkst, byMonth, byMonthDay, byDay } = rule;
    const byMonthSet = byMonth ? new Set(byMonth) : null;

    if (freq === "DAILY") {
        const date = startDate.add({ days: periodIndex * interval });
        if (byMonthSet && !byMonthSet.has(date.month))
            return { date, list: [] };
        if (byMonthDay && !matchesMonthDay(date, byMonthDay))
            return { date, list: [] };
        if (byDay && !byDay.some((item) => item.dow === date.dayOfWeek))
            return { date, list: [] };
        return { date, list: [date] };
    }

    if (freq === "WEEKLY") {
        const weekStart = week0Start.add({ days: periodIndex * interval * 7 });
        const dows = byDay
            ? [...new Set(byDay.map((item) => item.dow))]
            : [startDate.dayOfWeek];
        const offsets = dows
            .map((dow) => (dow - wkst + 7) % 7)
            .sort((a, b) => a - b);
        const list = [];
        for (const offset of offsets) {
            const candidate = weekStart.add({ days: offset });
            if (byMonthSet && !byMonthSet.has(candidate.month)) continue;
            if (byMonthDay && !matchesMonthDay(candidate, byMonthDay)) continue;
            list.push(candidate);
        }
        return { date: weekStart, list };
    }

    if (freq === "MONTHLY") {
        const ym = startYm.add({ months: periodIndex * interval });
        const anchor = Temporal.PlainDate.from({
            year: ym.year,
            month: ym.month,
            day: 1,
        });
        if (byMonthSet && !byMonthSet.has(ym.month))
            return { date: anchor, list: [] };
        const days = monthCandidateDays(
            ym.year,
            ym.month,
            startDate.day,
            byMonthDay,
            byDay,
        );
        return {
            date: anchor,
            list: days.map((day) =>
                Temporal.PlainDate.from({
                    year: ym.year,
                    month: ym.month,
                    day,
                }),
            ),
        };
    }

    // YEARLY
    const year = startDate.year + periodIndex * interval;
    const anchor = Temporal.PlainDate.from({ year, month: 1, day: 1 });
    // RFC 5545: without BYMONTH an ordinal BYDAY counts within the year (1MO is the year's
    // first Monday), so BYMONTHDAY only filters those days.
    if (!byMonth && byMonthDay && byDay) {
        return {
            date: anchor,
            list: resolveByDayInYear(year, byDay).filter((date) =>
                matchesMonthDay(date, byMonthDay),
            ),
        };
    }
    // In a YEARLY rule BYMONTHDAY without BYMONTH expands across every month.
    if (byMonth || byMonthDay) {
        const list = [];
        for (const month of byMonth ?? [
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
        ]) {
            const days = monthCandidateDays(
                year,
                month,
                startDate.day,
                byMonthDay,
                byDay,
            );
            for (const day of days) {
                list.push(Temporal.PlainDate.from({ year, month, day }));
            }
        }
        return { date: anchor, list };
    }
    if (byDay) {
        return { date: anchor, list: resolveByDayInYear(year, byDay) };
    }
    const dim = Temporal.PlainDate.from({
        year,
        month: startDate.month,
        day: 1,
    }).daysInMonth;
    if (startDate.day > dim) return { date: anchor, list: [] };
    return {
        date: anchor,
        list: [
            Temporal.PlainDate.from({
                year,
                month: startDate.month,
                day: startDate.day,
            }),
        ],
    };
}

// A UTC offset jump of a full local day (Samoa dropped 2011-12-30; Kwajalein
// skipped 1993-08-21) removes whole dates from the calendar: converting one of
// them resolves to some other day's instant, and the slow path folds them into
// that next occurrence. List the dates the zone jumped over between two local
// dates so the fast path can leave them out of COUNT.
const MAX_TZ_TRANSITIONS = 2_000;

function skippedLocalDates(fromDate, toDate, timezone) {
    const skipped = new Set();
    if (Temporal.PlainDate.compare(toDate, fromDate) <= 0) {
        return skipped;
    }
    let cursor = Temporal.PlainDateTime.from(
        `${fromDate.toString()}T00:00`,
    ).toZonedDateTime(timezone);
    const end = Temporal.PlainDateTime.from(
        `${toDate.toString()}T00:00`,
    ).toZonedDateTime(timezone);
    let transitions = 0;
    while (
        cursor.epochNanoseconds < end.epochNanoseconds &&
        transitions < MAX_TZ_TRANSITIONS
    ) {
        transitions++;
        const next = cursor.getTimeZoneTransition("next");
        if (!next) break;
        // The wall-clock dates just before and just after the transition:
        // when the jump crosses a whole local day, every date strictly
        // between the two is a calendar day the zone removed.
        const lastExisting = next.subtract({ nanoseconds: 1 }).toPlainDate();
        const firstExisting = next.toPlainDate();
        for (
            let day = lastExisting.add({ days: 1 });
            Temporal.PlainDate.compare(day, firstExisting) < 0;
            day = day.add({ days: 1 })
        ) {
            skipped.add(day.toString());
        }
        cursor = next;
    }
    return skipped;
}

function evaluateRRule({ rrule, dtstart, timezone, after, count, exdates }) {
    const startZdt = parseZonedStart(dtstart, timezone);
    const startDate = startZdt.toPlainDate();
    // The wall-clock time the schedule repeats at. A local dtstart inside a DST gap is moved
    // forward for its own instant, but later days keep the time as written.
    const startTime = OFFSET_RE.test(dtstart)
        ? startZdt.toPlainTime()
        : Temporal.PlainDateTime.from(dtstart).toPlainTime();
    const startInstant = startZdt.toInstant();

    const rule = parseRRule(rrule, timezone);
    const afterInstant =
        after !== undefined ? parseInstantInZone(after, timezone) : null;

    const excludedDates = new Set();
    const excludedInstants = new Set();
    if (exdates) {
        for (const item of exdates) {
            if (DATE_ONLY_RE.test(item)) {
                excludedDates.add(
                    Temporal.PlainDate.from(item, {
                        overflow: "reject",
                    }).toString(),
                );
            } else {
                excludedInstants.add(
                    parseInstantInZone(item, timezone).epochNanoseconds,
                );
            }
        }
    }

    const offsetFromWkst = (startDate.dayOfWeek - rule.wkst + 7) % 7;
    const week0Start = startDate.subtract({ days: offsetFromWkst });
    const startYm = Temporal.PlainYearMonth.from({
        year: startDate.year,
        month: startDate.month,
    });
    const untilCutoffDate = rule.until
        ? rule.until.toZonedDateTimeISO(timezone).toPlainDate().add({ days: 2 })
        : null;
    const maxYear = startDate.year + MAX_HORIZON_YEARS;
    // Candidates two or more local days before after can never be returned, so they skip
    // the costly wall-clock to instant conversion. They still count toward COUNT when they
    // are just as clearly after dtstart and before UNTIL. Without this a far-future after
    // on a daily rule took seconds.
    const skipBefore = afterInstant
        ? afterInstant
              .toZonedDateTimeISO(timezone)
              .toPlainDate()
              .subtract({ days: 1 })
        : null;
    const countFrom = startDate.add({ days: 1 });
    const countUntil = rule.until
        ? rule.until
              .toZonedDateTimeISO(timezone)
              .toPlainDate()
              .subtract({ days: 1 })
        : null;
    const afterLocalDate = afterInstant
        ? afterInstant.toZonedDateTimeISO(timezone).toPlainDate()
        : null;
    // Whole local days the zone skipped never yield an occurrence, so neither
    // the fast path nor this conversion may count them toward COUNT. Clamp the
    // transition scan to the evaluation horizon and UNTIL cutoff.
    let skippedScanEnd = afterLocalDate;
    if (skippedScanEnd) {
        const horizonEnd = Temporal.PlainDate.from({
            year: Math.min(maxYear, 9999),
            month: 12,
            day: 31,
        });
        if (Temporal.PlainDate.compare(skippedScanEnd, horizonEnd) > 0) {
            skippedScanEnd = horizonEnd;
        }
        if (
            untilCutoffDate &&
            Temporal.PlainDate.compare(skippedScanEnd, untilCutoffDate) > 0
        ) {
            skippedScanEnd = untilCutoffDate;
        }
    }
    const skippedDays = skippedScanEnd
        ? skippedLocalDates(startDate, skippedScanEnd, timezone)
        : new Set();

    const runs = [];
    let emittedByRule = 0;
    let lastInstant = null;
    let truncated = false;

    for (let period = 0; ; period++) {
        if (period >= MAX_PERIODS) {
            truncated = true;
            break;
        }
        const { date: anchorDate, list } = periodCandidates(
            rule,
            startDate,
            period,
            week0Start,
            startYm,
        );
        if (anchorDate.year > maxYear) {
            truncated = true;
            break;
        }
        if (
            untilCutoffDate &&
            Temporal.PlainDate.compare(anchorDate, untilCutoffDate) > 0
        ) {
            break;
        }

        let done = false;
        for (const candidateDate of list) {
            if (
                skipBefore &&
                Temporal.PlainDate.compare(candidateDate, skipBefore) < 0 &&
                !skippedDays.has(candidateDate.toString())
            ) {
                // A day the zone skipped yields no occurrence to count.
                if (
                    Temporal.PlainDate.compare(candidateDate, countFrom) > 0 &&
                    (!countUntil ||
                        Temporal.PlainDate.compare(candidateDate, countUntil) <
                            0)
                ) {
                    emittedByRule++;
                    if (rule.count !== null && emittedByRule >= rule.count) {
                        done = true;
                        break;
                    }
                    continue;
                }
            }
            // dtstart itself keeps its exact instant, which in a DST fold may be the later
            // of two equal wall-clock times.
            if (skippedDays.has(candidateDate.toString())) continue;
            const zdt = candidateDate.equals(startDate)
                ? startZdt
                : candidateDate
                      .toPlainDateTime(startTime)
                      .toZonedDateTime(timezone, {
                          disambiguation: "compatible",
                      });
            const inst = zdt.toInstant();

            if (inst.epochNanoseconds < startInstant.epochNanoseconds) continue;
            // A skipped local day (Samoa dropped 2011-12-30) resolves to the next day's
            // instant; one instant is one occurrence.
            if (inst.epochNanoseconds === lastInstant) continue;
            lastInstant = inst.epochNanoseconds;
            if (
                rule.until &&
                inst.epochNanoseconds > rule.until.epochNanoseconds
            ) {
                done = true;
                break;
            }

            emittedByRule++;

            const isExcluded =
                excludedDates.has(zdt.toPlainDate().toString()) ||
                excludedInstants.has(inst.epochNanoseconds);
            const passesAfter =
                !afterInstant ||
                inst.epochNanoseconds > afterInstant.epochNanoseconds;

            if (!isExcluded && passesAfter) {
                runs.push({
                    utc: inst.toString(),
                    local: zdt.toString(),
                    unixMillis: inst.epochMilliseconds,
                });
                if (runs.length >= count) {
                    done = true;
                    break;
                }
            }

            if (rule.count !== null && emittedByRule >= rule.count) {
                done = true;
                break;
            }
        }
        if (done) break;
    }

    return {
        timezone,
        dtstart: startZdt.toString(),
        rrule,
        runs,
        truncated,
    };
}

export const rruleTools = [
    [
        "next_rrule_runs",
        "Evaluate an RFC 5545 RRULE recurrence schedule in an IANA time zone using local wall-clock DST rules (compatible disambiguation). Supports FREQ (DAILY, WEEKLY, MONTHLY, YEARLY), INTERVAL, COUNT, UNTIL, BYDAY (with ordinals for MONTHLY/YEARLY), BYMONTHDAY, BYMONTH, and WKST. When after is provided, returns occurrences strictly after after (exclusive); otherwise starts at dtstart (inclusive). truncated is true if the search horizon was reached before collecting count runs or exhausting COUNT/UNTIL.",
        {
            rrule: z
                .string()
                .trim()
                .min(1)
                .max(500)
                .describe(
                    "RFC 5545 recurrence rule, e.g. FREQ=MONTHLY;BYDAY=2MO or RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=10",
                ),
            dtstart: timestamp.describe(
                "Schedule anchor start (ISO date or local/offset date-time)",
            ),
            timezone: zone.default("UTC"),
            after: timestamp
                .optional()
                .describe(
                    "Optional exclusive lower bound; only occurrences strictly after this instant/local time are returned",
                ),
            count: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe("Maximum number of occurrences to return (1..50)"),
            exdates: z
                .array(timestamp)
                .max(50)
                .optional()
                .describe(
                    "Optional ISO dates (exclude whole local day) or date-times (exclude exact instant) to skip",
                ),
        },
        evaluateRRule,
    ],
];
