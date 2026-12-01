import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

// Open-Meteo (https://open-meteo.com): free weather APIs, no key, fair use.
// Geocoding + forecast are public GETs; attribution is in every result.
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const MAX_RESPONSE_BYTES = 65536;

// WMO weather interpretation codes (https://open-meteo.com/en/docs).
const WMO_WEATHER = {
    0: "Clear sky",
    1: "Mainly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Depositing rime fog",
    51: "Light drizzle",
    53: "Moderate drizzle",
    55: "Dense drizzle",
    56: "Light freezing drizzle",
    57: "Dense freezing drizzle",
    61: "Slight rain",
    63: "Moderate rain",
    65: "Heavy rain",
    66: "Light freezing rain",
    67: "Heavy freezing rain",
    71: "Slight snow",
    73: "Moderate snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Slight rain showers",
    81: "Moderate rain showers",
    82: "Violent rain showers",
    85: "Slight snow showers",
    86: "Heavy snow showers",
    95: "Thunderstorm",
    96: "Thunderstorm with slight hail",
    99: "Thunderstorm with heavy hail",
};

export function weatherDescription(code) {
    return WMO_WEATHER[code] ?? `Unknown weather code ${code}`;
}

async function fetchJson(url, signal) {
    const response = await fetch(url, { redirect: "manual", signal });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Open-Meteo returned HTTP ${response.status}`);
    }
    return JSON.parse(
        await readResponseText(
            response,
            MAX_RESPONSE_BYTES,
            () => new Error("Open-Meteo response exceeds 64 KiB"),
        ),
    );
}

/** Resolve a place name to coordinates via Open-Meteo geocoding. */
export async function geocode(place) {
    const url = new URL(GEOCODING_URL);
    url.searchParams.set("name", place);
    url.searchParams.set("count", "1");
    url.searchParams.set("language", "en");
    url.searchParams.set("format", "json");
    const data = await fetchJson(url, AbortSignal.timeout(10000));
    const hit = data.results?.[0];
    if (!hit) throw new Error(`No place found for "${place}"`);
    return {
        name: hit.name,
        country: hit.country ?? null,
        latitude: hit.latitude,
        longitude: hit.longitude,
        timezone: hit.timezone ?? "auto",
    };
}

async function getForecast(latitude, longitude, days) {
    const url = new URL(FORECAST_URL);
    url.searchParams.set("latitude", String(latitude));
    url.searchParams.set("longitude", String(longitude));
    url.searchParams.set(
        "current",
        "temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code",
    );
    url.searchParams.set(
        "daily",
        "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    );
    url.searchParams.set("forecast_days", String(days));
    url.searchParams.set("timezone", "auto");
    return fetchJson(url, AbortSignal.timeout(10000));
}

function placeLabel(place, latitude, longitude) {
    return place
        ? { name: place.name, country: place.country }
        : { name: `${latitude}, ${longitude}`, country: null };
}

async function resolvePlace(args) {
    if (args.place) return geocode(args.place);
    if (args.latitude === undefined || args.longitude === undefined) {
        throw new Error(
            'Give a "place" name, or both "latitude" and "longitude".',
        );
    }
    return {
        name: `${args.latitude}, ${args.longitude}`,
        country: null,
        latitude: args.latitude,
        longitude: args.longitude,
        timezone: "auto",
    };
}

function dailyDays(data) {
    return data.daily.time.map((date, i) => ({
        date,
        weather: weatherDescription(data.daily.weather_code[i]),
        high_c: data.daily.temperature_2m_max[i],
        low_c: data.daily.temperature_2m_min[i],
        precipitation_probability_pct:
            data.daily.precipitation_probability_max[i] ?? null,
    }));
}

const placeShape = {
    place: z.string().trim().min(1).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
};

export const weatherTools = [
    [
        "weather_current",
        "Current weather for a place name or coordinates, with today's high/low. Source: Open-Meteo (open-meteo.com), free, no key. No caller credentials are sent.",
        { ...placeShape },
        async (args) => {
            const place = await resolvePlace(args);
            const data = await getForecast(place.latitude, place.longitude, 1);
            const days = dailyDays(data);
            return {
                ...placeLabel(place, args.latitude, args.longitude),
                latitude: place.latitude,
                longitude: place.longitude,
                timezone: data.timezone,
                current: {
                    time: data.current.time,
                    temperature_c: data.current.temperature_2m,
                    feels_like_c: data.current.apparent_temperature,
                    humidity_pct: data.current.relative_humidity_2m,
                    wind_kmh: data.current.wind_speed_10m,
                    weather: weatherDescription(data.current.weather_code),
                },
                today: days[0],
                source: "Weather data by Open-Meteo.com",
            };
        },
    ],
    [
        "weather_forecast",
        "Daily weather forecast for a place name or coordinates, 1-7 days (default 3), with high/low and precipitation probability. Source: Open-Meteo (open-meteo.com), free, no key. No caller credentials are sent.",
        {
            ...placeShape,
            days: z.number().int().min(1).max(7).default(3),
        },
        async (args) => {
            const place = await resolvePlace(args);
            const data = await getForecast(
                place.latitude,
                place.longitude,
                args.days,
            );
            return {
                ...placeLabel(place, args.latitude, args.longitude),
                latitude: place.latitude,
                longitude: place.longitude,
                timezone: data.timezone,
                // Trim to the requested day count; the API normally
                // returns exactly forecast_days, but never return more.
                days: dailyDays(data).slice(0, args.days),
                source: "Weather data by Open-Meteo.com",
            };
        },
    ],
];
