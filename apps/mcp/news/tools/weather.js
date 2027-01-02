import * as z from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

// api.weather.gov covers the United States, its territories and the adjacent marine
// areas. The list endpoint answers with several hundred kilobytes for a large state,
// almost all of it description and instruction prose, so the list returns the compact
// fields and the detail tool reads the long text for one alert.
//
// NWS negotiates the format from Accept and serves Atom as soon as
// application/atom+xml appears, which is why this fetch asks for JSON alone instead
// of reusing the shared JSON-or-feed client in ../fetch.js.
const USER_AGENT =
    "Pollinations-News/0.1 (+https://pollinations.ai; hello@pollinations.ai)";
const ACTIVE = "https://api.weather.gov/alerts/active";
const ALERTS = "https://api.weather.gov/alerts";
const POINTS = "https://api.weather.gov/points";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_LIMIT = 50;
const MAX_HOURS = 48;

const areaCodes = z
    .string()
    .regex(
        /^[A-Z]{2}(,[A-Z]{2})*$/,
        'Use uppercase two-letter codes such as "CA" or "CA,OR". Marine areas such as "GM" are accepted too.',
    )
    .describe(
        'Where to look: a state or territory code such as "CA", a comma-separated list such as "CA,OR", or a marine area such as "GM".',
    );

async function nws(url) {
    const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
        redirect: "follow",
    });
    try {
        if (response.status === 404) return null;
        if (!response.ok)
            throw new Error(
                `api.weather.gov answered HTTP ${response.status}${response.status === 429 ? "; rate limited, try later" : ""}.`,
            );
        return JSON.parse(
            await readResponseText(
                response,
                MAX_BYTES,
                () =>
                    new Error(
                        "Weather response exceeds 8 MiB; narrow the area.",
                    ),
            ),
        );
    } finally {
        await response.body?.cancel();
    }
}

function compactPeriod(period) {
    return {
        name: period.name ?? null,
        startTime: period.startTime ?? null,
        endTime: period.endTime ?? null,
        isDaytime: period.isDaytime ?? null,
        temperature: period.temperature ?? null,
        temperatureUnit: period.temperatureUnit ?? null,
        precipitation_percent: period.probabilityOfPrecipitation?.value ?? null,
        windSpeed: period.windSpeed ?? null,
        windDirection: period.windDirection ?? null,
        shortForecast: period.shortForecast ?? null,
        detailedForecast: period.detailedForecast ?? "",
    };
}

function nwsForecastUrl(address) {
    let url;
    try {
        url = new URL(address);
    } catch {
        url = null;
    }
    if (url?.origin !== "https://api.weather.gov")
        throw new Error(
            "The NWS returned a forecast address outside https://api.weather.gov/.",
        );
    return url.href;
}

async function forecastPeriods(address) {
    const forecast = await nws(nwsForecastUrl(address));
    if (!forecast)
        throw new Error("The NWS forecast is not available for this point.");
    const periods = forecast.properties?.periods;
    if (!Array.isArray(periods) || periods.length === 0)
        throw new Error(
            "The NWS forecast response did not include any forecast periods.",
        );
    return periods;
}

/** The fields that fit in a list entry. Long prose stays in weather_alert. */
function compact(properties) {
    return {
        id: properties.id,
        event: properties.event,
        severity: properties.severity,
        urgency: properties.urgency,
        certainty: properties.certainty,
        status: properties.status,
        message_type: properties.messageType,
        category: properties.category,
        response: properties.response,
        sender_name: properties.senderName,
        headline: properties.headline,
        area_desc: properties.areaDesc,
        sent: properties.sent,
        onset: properties.onset,
        ends: properties.ends,
        expires: properties.expires,
    };
}

export const weatherTools = [
    [
        "weather_alerts",
        "Active weather alerts from the US National Weather Service: warnings, watches and advisories in force right now. Covers the United States, its territories and the adjacent marine areas. Filter by area and optionally by severity or urgency. Returns compact entries with id, event, severity, urgency, certainty, status, message_type, category, response, sender_name, headline, area_desc, sent, onset, ends and expires. Read the full description and safety instruction for one alert with weather_alert.",
        z.object({
            area: areaCodes,
            severity: z
                .enum(["Extreme", "Severe", "Moderate", "Minor", "Unknown"])
                .optional()
                .describe("Only alerts at this severity."),
            urgency: z
                .enum(["Immediate", "Expected", "Future", "Past", "Unknown"])
                .optional()
                .describe("Only alerts at this urgency."),
            limit: z
                .number()
                .int()
                .min(1)
                .max(MAX_LIMIT)
                .default(20)
                .describe(
                    "Most alerts to return, 20 by default. The NWS endpoint has no limit parameter, so the list is capped after it arrives.",
                ),
        }),
        async ({ area, severity, urgency, limit }) => {
            const params = new URLSearchParams({ area });
            if (severity) params.set("severity", severity);
            if (urgency) params.set("urgency", urgency);
            const collection = await nws(`${ACTIVE}?${params}`);
            if (!Array.isArray(collection?.features))
                throw new Error(
                    "NWS did not return an active alerts collection. Try again later.",
                );
            return collection.features
                .slice(0, limit)
                .map(({ properties }) => compact(properties));
        },
    ],
    [
        "weather_alert",
        "Read one active weather alert by the id from weather_alerts. Returns the list fields plus description (what is happening and where) and instruction (what the sender advises people to do), which the list leaves out because they are long. Alerts expire, so an id that no longer resolves means the alert is over rather than that the id was wrong.",
        z.object({
            id: z
                .string()
                .min(8)
                .max(300)
                .describe(
                    'The alert id from weather_alerts, an URN such as "urn:oid:2.49.0.1.840.0.73f2...".',
                ),
        }),
        async ({ id }) => {
            const alert = await nws(`${ALERTS}/${encodeURIComponent(id)}`);
            if (!alert)
                throw new Error(
                    `No alert with id "${id}". It may have expired; list the area again with weather_alerts.`,
                );
            const properties = alert.properties ?? {};
            return {
                ...compact(properties),
                description: properties.description,
                instruction: properties.instruction,
            };
        },
    ],
    [
        "weather_forecast",
        "Weather forecast from the US National Weather Service for a point in the United States, its territories or adjacent marine areas. Returns the nearest place name, time zone, daily periods (day and night, up to seven days) and optionally hourly periods. Use weather_alerts for active warnings. NWS only covers US locations; a point outside its coverage returns a tool error.",
        z.object({
            latitude: z
                .number()
                .min(-90)
                .max(90)
                .describe("Latitude in decimal degrees."),
            longitude: z
                .number()
                .min(-180)
                .max(180)
                .describe("Longitude in decimal degrees."),
            hours: z
                .number()
                .int()
                .min(1)
                .max(MAX_HOURS)
                .optional()
                .describe(
                    `Also return this many hourly periods, 1 to ${MAX_HOURS}. Omit for daily periods only.`,
                ),
        }),
        async ({ latitude, longitude, hours }) => {
            // NWS asks callers to send at most four decimal places.
            const point = await nws(
                `${POINTS}/${Number(latitude.toFixed(4))},${Number(longitude.toFixed(4))}`,
            );
            const properties = point?.properties;
            if (
                !properties?.forecast ||
                (hours !== undefined && !properties.forecastHourly)
            )
                throw new Error(
                    "The National Weather Service has no forecast for this point. It covers the United States, its territories and adjacent marine areas.",
                );
            const daily = await forecastPeriods(properties.forecast);
            const hourly =
                hours === undefined
                    ? null
                    : (await forecastPeriods(properties.forecastHourly)).slice(
                          0,
                          hours,
                      );
            const relative = properties.relativeLocation?.properties;
            return {
                location: {
                    city: relative?.city ?? null,
                    state: relative?.state ?? null,
                    latitude,
                    longitude,
                    timeZone: properties.timeZone ?? null,
                },
                daily: daily.map(compactPeriod),
                ...(hourly && { hourly: hourly.map(compactPeriod) }),
            };
        },
    ],
];
