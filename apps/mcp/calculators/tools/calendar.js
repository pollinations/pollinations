import { Temporal } from "temporal-polyfill";
import { z } from "zod";

// Weekday/business-day logic on top of Temporal's plain calendar dates:
// no clock, no time zone, no locale.
const DAY_NAMES = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// Zod guarantees the YYYY-MM-DD shape; Temporal rejects impossible days and
// months. overflow:"reject" is required for the object form too, because the
// default silently rolls 2026-02-29 to 2026-02-28.
function plainDate(iso) {
    return Temporal.PlainDate.from(iso, { overflow: "reject" });
}

// Business days in (from, until]: whole weeks are counted arithmetically, so a
// range of centuries costs no more than a week, then the holidays that fall on
// a working day inside the range are taken off. holidays is a Set of ISO dates,
// so a date listed twice is taken off once.
function countBusinessDays(from, until, weekend, holidays) {
    const days = from.until(until, { largestUnit: "days" }).days;
    let count = Math.floor(days / 7) * (7 - weekend.size);
    for (let offset = 1; offset <= days % 7; offset += 1)
        if (!weekend.has(((from.dayOfWeek - 1 + offset) % 7) + 1)) count += 1;
    for (const iso of holidays) {
        const holiday = plainDate(iso);
        if (
            Temporal.PlainDate.compare(holiday, from) > 0 &&
            Temporal.PlainDate.compare(holiday, until) <= 0 &&
            !weekend.has(holiday.dayOfWeek)
        )
            count -= 1;
    }
    return count;
}

export const calendarTools = [
    [
        "date_weekday",
        "Weekday of a Gregorian date. Returns the English weekday name, the ISO date and dayOfWeek (1=Monday..7=Sunday, ISO 8601). No clock, locale or time zone involved.",
        {
            date: isoDate.describe("Gregorian date, ISO YYYY-MM-DD"),
        },
        ({ date }) => {
            const value = plainDate(date);
            return {
                weekday: DAY_NAMES[value.dayOfWeek - 1],
                iso: value.toString(),
                dayOfWeek: value.dayOfWeek,
            };
        },
    ],
    [
        "date_diff",
        "Signed difference between two ISO Gregorian dates in whole days and weeks. A positive result means the second date is later; dates are calendar dates only, with no clock, locale or time zone.",
        {
            from: isoDate.describe("Start date, ISO YYYY-MM-DD"),
            to: isoDate.describe("End date, ISO YYYY-MM-DD"),
        },
        ({ from, to }) => {
            const start = plainDate(from);
            const end = plainDate(to);
            const days = start.until(end, { largestUnit: "days" }).days;
            return {
                from: start.toString(),
                to: end.toString(),
                days,
                weeks: days / 7,
            };
        },
    ],
    [
        "add_business_days",
        "Business-day calendar math from an ISO date, which is itself never counted. With days, returns the next N business dates after it; with until, counts the business days in (from, until]. Weekends are Saturday and Sunday unless weekend says otherwise, and listed holidays are skipped; public holidays are not built in. Fails if the dates would pass year 9999.",
        {
            from: isoDate.describe(
                "Start date, ISO YYYY-MM-DD; it is excluded from the result",
            ),
            days: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe("How many business days to return"),
            until: isoDate
                .optional()
                .describe(
                    "End date, ISO YYYY-MM-DD, on or after from: count the business days up to and including it instead of listing dates",
                ),
            weekend: z
                .array(z.enum(WEEKDAYS))
                .max(6)
                .default(["sat", "sun"])
                .describe(
                    'Non-working weekdays, "mon".."sun". Defaults to ["sat", "sun"]; [] makes every day a working day.',
                ),
            holidays: z
                .array(isoDate)
                .max(500)
                .default([])
                .describe(
                    "Extra non-working dates, ISO YYYY-MM-DD, for example public holidays",
                ),
        },
        ({ from, days, until, weekend, holidays }) => {
            if ((days === undefined) === (until === undefined))
                throw new Error("give exactly one of days or until.");
            const start = plainDate(from);
            const off = new Set(
                weekend.map((day) => WEEKDAYS.indexOf(day) + 1),
            );
            if (off.size === 7)
                throw new Error("weekend cannot cover all seven days.");
            const skip = new Set(
                holidays.map((iso) => plainDate(iso).toString()),
            );
            if (until !== undefined) {
                const end = plainDate(until);
                if (Temporal.PlainDate.compare(end, start) < 0)
                    throw new Error("until must not be before from.");
                return {
                    business_days: countBusinessDays(start, end, off, skip),
                };
            }
            const dates = [];
            let date = start;
            while (dates.length < days) {
                date = date.add({ days: 1 });
                // PlainDate happily rolls 9999-12-31 into "+010000-01-01";
                // stop before formatting to keep the four-digit contract.
                if (date.year > 9999)
                    throw new Error("business days pass year 9999");
                if (!off.has(date.dayOfWeek) && !skip.has(date.toString()))
                    dates.push(date.toString());
            }
            return { dates };
        },
    ],
    [
        "iso_week",
        "ISO 8601 week date for a Gregorian date. Week 1 contains the first Thursday, so weekYear can differ from the calendar year near New Year. dayOfWeek is 1=Monday..7=Sunday.",
        {
            date: isoDate.describe("Gregorian date, ISO YYYY-MM-DD"),
        },
        ({ date }) => {
            const value = plainDate(date);
            const weekYear = value.yearOfWeek;
            const week = value.weekOfYear;
            return {
                iso: value.toString(),
                isoWeekDate: `${String(weekYear).padStart(4, "0")}-W${String(week).padStart(2, "0")}-${value.dayOfWeek}`,
                weekYear,
                week,
                dayOfWeek: value.dayOfWeek,
            };
        },
    ],
];
