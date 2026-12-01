import { Temporal } from "temporal-polyfill";
import { z } from "zod";

const WEEKDAY_TO_ISO = {
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
    sun: 7,
};

const ISO_TO_WEEKDAY_NAME = [
    "",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

const isoDate = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("ISO calendar date as YYYY-MM-DD");

const weekdayName = z
    .string()
    .regex(/^(mon|tue|wed|thu|fri|sat|sun)$/i)
    .describe('Weekday abbreviation: "mon".."sun" (case-insensitive)');

function parseDate(value) {
    return Temporal.PlainDate.from(value, { overflow: "reject" });
}

function parseWeekend(days) {
    const set = new Set(days.map((day) => WEEKDAY_TO_ISO[day.toLowerCase()]));
    if (set.size >= 7) {
        throw new Error("weekend cannot include all 7 days of the week");
    }
    return set;
}

function parseHolidays(holidays) {
    const map = new Map();
    for (const value of holidays) {
        const date = parseDate(value);
        map.set(date.toString(), date);
    }
    return map;
}

function isBusinessDay(date, weekendSet, holidayMap) {
    return !weekendSet.has(date.dayOfWeek) && !holidayMap.has(date.toString());
}

function countBusinessDays(
    startDate,
    endDate,
    inclusive,
    weekendSet,
    holidayMap,
) {
    const isStartBusinessDay = isBusinessDay(startDate, weekendSet, holidayMap);
    const calendarDays = startDate.until(endDate, { largestUnit: "days" }).days;
    const cmp = Temporal.PlainDate.compare(startDate, endDate);

    if (!inclusive && cmp === 0) {
        return {
            start: startDate.toString(),
            end: endDate.toString(),
            inclusive,
            businessDays: 0,
            calendarDays,
            isStartBusinessDay,
            weekendDaysSkipped: 0,
            holidaysSkipped: 0,
        };
    }

    const sign = cmp <= 0 ? 1 : -1;
    const lo = cmp <= 0 ? startDate : endDate;
    const hi = cmp <= 0 ? endDate : startDate;
    const rangeStart = inclusive ? lo : lo.add({ days: 1 });
    const rangeEnd = hi;
    const totalDays =
        rangeStart.until(rangeEnd, { largestUnit: "days" }).days + 1;

    const fullWeeks = Math.floor(totalDays / 7);
    const remainder = totalDays % 7;
    let weekendDaysSkipped = fullWeeks * weekendSet.size;
    for (let i = 0; i < remainder; i += 1) {
        const dow = ((rangeStart.dayOfWeek - 1 + i) % 7) + 1;
        if (weekendSet.has(dow)) weekendDaysSkipped += 1;
    }

    let holidaysSkipped = 0;
    for (const holiday of holidayMap.values()) {
        if (
            Temporal.PlainDate.compare(holiday, rangeStart) >= 0 &&
            Temporal.PlainDate.compare(holiday, rangeEnd) <= 0 &&
            !weekendSet.has(holiday.dayOfWeek)
        ) {
            holidaysSkipped += 1;
        }
    }

    const absBusinessDays = totalDays - weekendDaysSkipped - holidaysSkipped;
    return {
        start: startDate.toString(),
        end: endDate.toString(),
        inclusive,
        businessDays: absBusinessDays === 0 ? 0 : sign * absBusinessDays,
        calendarDays,
        isStartBusinessDay,
        weekendDaysSkipped,
        holidaysSkipped,
    };
}

function addBusinessDays(startDate, add, weekendSet, holidayMap) {
    const isStartBusinessDay = isBusinessDay(startDate, weekendSet, holidayMap);
    const holidayOffsets = new Set();
    for (const holiday of holidayMap.values()) {
        holidayOffsets.add(
            startDate.until(holiday, { largestUnit: "days" }).days,
        );
    }

    let offset = 0;
    let dow = startDate.dayOfWeek;
    let remaining = Math.abs(add);
    const step = add >= 0 ? 1 : -1;
    let weekendDaysSkipped = 0;
    let holidaysSkipped = 0;

    while (remaining > 0) {
        offset += step;
        dow = ((dow - 1 + step + 7) % 7) + 1;
        if (weekendSet.has(dow)) {
            weekendDaysSkipped += 1;
        } else if (holidayOffsets.has(offset)) {
            holidaysSkipped += 1;
        } else {
            remaining -= 1;
        }
    }

    const resultDate =
        offset === 0 ? startDate : startDate.add({ days: offset });
    return {
        start: startDate.toString(),
        add,
        result: resultDate.toString(),
        weekday: ISO_TO_WEEKDAY_NAME[resultDate.dayOfWeek],
        calendarDays: offset,
        isStartBusinessDay,
        weekendDaysSkipped,
        holidaysSkipped,
    };
}

export const businessDaysTools = [
    [
        "business_days",
        "Count business days between two ISO calendar dates (start and end) or add/subtract business days from a start date (start and add). Provide exactly one of end or add. In count mode, inclusive defaults to false and counts business days in (start, end] (e.g. Mon -> Tue = 1, Fri -> Mon = 1, Mon -> Mon = 0; negative when start > end); when inclusive is true, counts [start, end]. Supports custom weekend weekdays (default Sat/Sun) and up to 500 ISO holiday dates.",
        {
            start: isoDate,
            end: isoDate.optional(),
            add: z
                .number()
                .int()
                .min(-10000)
                .max(10000)
                .optional()
                .describe(
                    "Number of business days to add (positive) or subtract (negative), from -10000 to 10000",
                ),
            inclusive: z
                .boolean()
                .default(false)
                .describe(
                    "Count mode only: when false (default), counts (start, end]; when true, counts [start, end]",
                ),
            weekend: z
                .array(weekdayName)
                .max(6)
                .default(["sat", "sun"])
                .describe(
                    '0 to 6 weekend weekday abbreviations ("mon".."sun", case-insensitive). Defaults to ["sat", "sun"].',
                ),
            holidays: z
                .array(isoDate)
                .max(500)
                .default([])
                .describe(
                    "Optional list of up to 500 ISO holiday dates (YYYY-MM-DD) excluded as non-business days",
                ),
        },
        ({ start, end, add, inclusive, weekend, holidays }) => {
            if ((end === undefined) === (add === undefined)) {
                throw new Error("Provide exactly one of end or add");
            }
            const startDate = parseDate(start);
            const weekendSet = parseWeekend(weekend);
            const holidayMap = parseHolidays(holidays);

            if (end !== undefined) {
                return countBusinessDays(
                    startDate,
                    parseDate(end),
                    inclusive,
                    weekendSet,
                    holidayMap,
                );
            }
            return addBusinessDays(startDate, add, weekendSet, holidayMap);
        },
    ],
];
