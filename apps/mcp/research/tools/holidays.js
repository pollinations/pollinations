// Public holidays from the keyless OpenHolidays API. Its terms allow
// commercial use, unlike Nager.Holidays, which needs a sponsorship.
import { z } from "zod";
import { fetchText } from "../fetch.js";

const API_ROOT = "https://openholidaysapi.org";
const WEEKDAYS = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];

// Countries published by OpenHolidays API (data: openpotato/openholidaysapi.data).
export const SUPPORTED_COUNTRIES = Object.freeze([
    "AD",
    "AL",
    "AT",
    "BE",
    "BG",
    "BY",
    "BR",
    "CH",
    "CZ",
    "DE",
    "EE",
    "ES",
    "FR",
    "HR",
    "HU",
    "IE",
    "IT",
    "LI",
    "LT",
    "LU",
    "LV",
    "MC",
    "MD",
    "MT",
    "MX",
    "NL",
    "PL",
    "PT",
    "RO",
    "RS",
    "SE",
    "SI",
    "SK",
    "SM",
    "VA",
    "ZA",
]);
const COUNTRY_SET = new Set(SUPPORTED_COUNTRIES);

const countrySchema = z
    .string()
    .trim()
    .regex(
        /^[A-Za-z]{2}$/,
        "country must be a two-letter ISO 3166-1 alpha-2 code such as DE",
    )
    .describe(
        `ISO 3166-1 alpha-2 country code covered by OpenHolidays API: ${SUPPORTED_COUNTRIES.join(", ")}.`,
    );

const yearSchema = z
    .number()
    .int()
    .min(1900)
    .max(2100)
    .optional()
    .describe(
        "Calendar year to list, for example 2026. Defaults to the current year in UTC. Earliest data varies by country (mostly 2012-2020).",
    );

/** Calendar weekday of an ISO YYYY-MM-DD date, with no time zone shift. */
export function weekdayOf(date) {
    const time = Date.parse(`${date}T00:00:00Z`);
    return Number.isNaN(time) ? null : WEEKDAYS[new Date(time).getUTCDay()];
}

function englishName(names) {
    if (!Array.isArray(names)) return String(names ?? "");
    const match = names.find(
        (item) => String(item?.language ?? "").toUpperCase() === "EN",
    );
    return String((match ?? names[0])?.text ?? "");
}

export const holidayTools = [
    [
        "public_holidays",
        `List the public holidays of a country for one calendar year from OpenHolidays API. Covers 36 countries: ${SUPPORTED_COUNTRIES.join(", ")}. Returns date, weekday, English name, whether the holiday is nationwide, and ISO 3166-2 subdivision codes for regional holidays. Only public holidays are returned (bank and optional holidays are left out). Earliest data varies by country (mostly 2012-2020). Keyless public source; cite OpenHolidays API.`,
        {
            country: countrySchema,
            year: yearSchema,
        },
        async ({ country, year }) => {
            const code = country.toUpperCase();
            if (!COUNTRY_SET.has(code)) {
                throw new Error(
                    `OpenHolidays API does not publish holidays for ${code}. Supported country codes: ${SUPPORTED_COUNTRIES.join(", ")}.`,
                );
            }
            const targetYear = year ?? new Date().getUTCFullYear();
            const url = new URL(`${API_ROOT}/PublicHolidays`);
            url.searchParams.set("countryIsoCode", code);
            url.searchParams.set("languageIsoCode", "EN");
            url.searchParams.set("validFrom", `${targetYear}-01-01`);
            url.searchParams.set("validTo", `${targetYear}-12-31`);

            let text;
            try {
                text = await fetchText(url);
            } catch (error) {
                const message = String(error?.message ?? "");
                if (message.includes("HTTP 400")) {
                    throw new Error(
                        "OpenHolidays API rejected the request. It accepts a date range of at most 3 years.",
                    );
                }
                throw error;
            }
            // An empty reply means no entries. Anything else must be a JSON list.
            if (text.trim() === "") return [];
            let holidays;
            try {
                holidays = JSON.parse(text);
            } catch {
                throw new Error("OpenHolidays API returned a non-JSON reply.");
            }
            if (!Array.isArray(holidays)) {
                throw new Error(
                    "OpenHolidays API returned an unexpected reply (expected a list of holidays).",
                );
            }
            return holidays
                .filter((holiday) => holiday?.type === "Public")
                .map((holiday) => ({
                    date: holiday.startDate,
                    weekday: weekdayOf(holiday.startDate),
                    name: englishName(holiday.name),
                    national: holiday.nationwide === true,
                    subdivisions: Array.isArray(holiday.subdivisions)
                        ? holiday.subdivisions
                              .map((subdivision) => subdivision?.code)
                              .filter(Boolean)
                        : [],
                }));
        },
    ],
];
