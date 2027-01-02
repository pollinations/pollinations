import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readResponseText } from "../../../shared/response-bytes.ts";

const USER_AGENT = "Pollinations-Geo/0.1 (hello@pollinations.ai)";
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 10_000;
const FEET_PER_METER = 3.280839895;

const latitudeSchema = z
    .number()
    .min(-90)
    .max(90)
    .describe("Latitude in decimal degrees (-90 to 90).");

const longitudeSchema = z
    .number()
    .min(-180)
    .max(180)
    .describe("Longitude in decimal degrees (-180 to 180).");

const countryCodeSchema = z
    .string()
    .trim()
    .regex(
        /^[A-Za-z]{2}$/,
        "Use a two-letter ISO 3166-1 alpha-2 country code (e.g. US, DE, JP).",
    )
    .transform((v) => v.toUpperCase());

function round(value, digits = 2) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

// URLs are constructed strictly from fixed public API origins, never caller URLs.
export async function fetchJson(
    url,
    { allowNotFound = false, fetchImpl = fetch } = {},
) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response;
    try {
        response = await fetchImpl(url, {
            headers: {
                "User-Agent": USER_AGENT,
                Accept: "application/json",
            },
            redirect: "follow",
            signal: controller.signal,
        });
        if (allowNotFound && response.status === 404) return null;
        if (!response.ok) {
            throw new Error(
                `${new URL(url).hostname} returned HTTP ${response.status}${response.status === 429 ? "; rate limited, retry later" : ""}.`,
            );
        }
        const text = await readResponseText(
            response,
            MAX_BYTES,
            () =>
                new Error(
                    `Source response exceeds ${MAX_BYTES / 1024} KiB; narrow the query.`,
                ),
        );
        return JSON.parse(text);
    } finally {
        controller.abort();
        clearTimeout(timer);
        await response?.body?.cancel().catch(() => {});
    }
}

export async function geocodePlace(
    { query, country_code, language = "en", limit = 5 },
    fetchImpl = fetch,
) {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", query);
    url.searchParams.set("count", String(limit));
    url.searchParams.set("language", language);
    url.searchParams.set("format", "json");
    if (country_code) url.searchParams.set("countryCode", country_code);

    const data = await fetchJson(url.toString(), { fetchImpl });
    const raw = Array.isArray(data?.results) ? data.results : [];
    const results = raw.map((item) => ({
        name: item.name ?? null,
        country: item.country ?? null,
        countryCode: item.country_code ?? null,
        admin1: item.admin1 ?? null,
        admin2: item.admin2 ?? null,
        latitude: round(item.latitude, 5),
        longitude: round(item.longitude, 5),
        elevationMeters: round(item.elevation, 1),
        timezone: item.timezone ?? null,
        population:
            typeof item.population === "number" ? item.population : null,
        featureCode: item.feature_code ?? null,
        postcodes: Array.isArray(item.postcodes)
            ? item.postcodes.slice(0, 10)
            : [],
    }));
    return {
        query,
        countryCode: country_code ?? null,
        count: results.length,
        results,
    };
}

export async function lookupPostalCode(
    { country_code, postal_code },
    fetchImpl = fetch,
) {
    const cc = country_code.toLowerCase();
    const encoded = encodeURIComponent(postal_code.trim());
    const url = `https://api.zippopotam.us/${cc}/${encoded}`;
    const data = await fetchJson(url, { allowNotFound: true, fetchImpl });
    if (!data) {
        return {
            countryCode: country_code,
            postalCode: postal_code.trim(),
            found: false,
            places: [],
        };
    }
    const places = (Array.isArray(data.places) ? data.places : []).map((p) => {
        const lat = Number(p.latitude);
        const lon = Number(p.longitude);
        return {
            name: p["place name"] ?? null,
            state: p.state ?? null,
            stateAbbreviation: p["state abbreviation"] ?? null,
            latitude: Number.isFinite(lat) ? round(lat, 5) : null,
            longitude: Number.isFinite(lon) ? round(lon, 5) : null,
        };
    });
    return {
        country: data.country ?? null,
        countryCode: data["country abbreviation"] ?? country_code,
        postalCode: data["post code"] ?? postal_code.trim(),
        found: true,
        places,
    };
}

export async function getElevation({ points }, fetchImpl = fetch) {
    const url = new URL("https://api.open-meteo.com/v1/elevation");
    url.searchParams.set("latitude", points.map((p) => p.latitude).join(","));
    url.searchParams.set("longitude", points.map((p) => p.longitude).join(","));

    const data = await fetchJson(url.toString(), { fetchImpl });
    const elevations = Array.isArray(data?.elevation) ? data.elevation : [];
    const results = points.map((p, i) => {
        const meters =
            typeof elevations[i] === "number" && Number.isFinite(elevations[i])
                ? round(elevations[i], 1)
                : null;
        return {
            latitude: p.latitude,
            longitude: p.longitude,
            elevationMeters: meters,
            elevationFeet:
                meters === null ? null : round(meters * FEET_PER_METER, 1),
        };
    });

    const valid = results
        .map((r) => r.elevationMeters)
        .filter((v) => v !== null);
    let gain = 0;
    let loss = 0;
    for (let i = 1; i < valid.length; i++) {
        const diff = valid[i] - valid[i - 1];
        if (diff > 0) gain += diff;
        else if (diff < 0) loss += -diff;
    }

    return {
        count: results.length,
        points: results,
        summary:
            valid.length > 0
                ? {
                      minMeters: Math.min(...valid),
                      maxMeters: Math.max(...valid),
                      elevationGainMeters: round(gain, 1),
                      elevationLossMeters: round(loss, 1),
                  }
                : null,
    };
}

function usAqiCategory(aqi) {
    if (typeof aqi !== "number" || !Number.isFinite(aqi)) return null;
    if (aqi <= 50) return "Good";
    if (aqi <= 100) return "Moderate";
    if (aqi <= 150) return "Unhealthy for Sensitive Groups";
    if (aqi <= 200) return "Unhealthy";
    if (aqi <= 300) return "Very Unhealthy";
    return "Hazardous";
}

function europeanAqiCategory(aqi) {
    if (typeof aqi !== "number" || !Number.isFinite(aqi)) return null;
    if (aqi <= 20) return "Good";
    if (aqi <= 40) return "Fair";
    if (aqi <= 60) return "Moderate";
    if (aqi <= 80) return "Poor";
    if (aqi <= 100) return "Very Poor";
    return "Extremely Poor";
}

function uvCategory(uv) {
    if (typeof uv !== "number" || !Number.isFinite(uv)) return null;
    if (uv < 3) return "Low";
    if (uv < 6) return "Moderate";
    if (uv < 8) return "High";
    if (uv < 11) return "Very High";
    return "Extreme";
}

export async function getAirQuality(
    { latitude, longitude },
    fetchImpl = fetch,
) {
    const url = new URL(
        "https://air-quality-api.open-meteo.com/v1/air-quality",
    );
    url.searchParams.set("latitude", String(latitude));
    url.searchParams.set("longitude", String(longitude));
    url.searchParams.set(
        "current",
        "us_aqi,european_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,uv_index,dust",
    );
    url.searchParams.set("timezone", "auto");

    const data = await fetchJson(url.toString(), { fetchImpl });
    const c = data?.current ?? {};
    const u = data?.current_units ?? {};
    return {
        latitude: round(data?.latitude ?? latitude, 5),
        longitude: round(data?.longitude ?? longitude, 5),
        timezone: data?.timezone ?? null,
        elevationMeters: round(data?.elevation, 1),
        observedAt: c.time ?? null,
        usAqi: round(c.us_aqi, 0),
        usAqiCategory: usAqiCategory(c.us_aqi),
        europeanAqi: round(c.european_aqi, 0),
        europeanAqiCategory: europeanAqiCategory(c.european_aqi),
        uvIndex: round(c.uv_index, 1),
        uvCategory: uvCategory(c.uv_index),
        pollutants: {
            pm2_5: round(c.pm2_5, 1),
            pm10: round(c.pm10, 1),
            ozone: round(c.ozone, 1),
            nitrogenDioxide: round(c.nitrogen_dioxide, 1),
            sulphurDioxide: round(c.sulphur_dioxide, 1),
            carbonMonoxide: round(c.carbon_monoxide, 1),
            dust: round(c.dust, 1),
        },
        units: {
            pm2_5: u.pm2_5 ?? "μg/m³",
            pm10: u.pm10 ?? "μg/m³",
            ozone: u.ozone ?? "μg/m³",
            nitrogenDioxide: u.nitrogen_dioxide ?? "μg/m³",
            sulphurDioxide: u.sulphur_dioxide ?? "μg/m³",
            carbonMonoxide: u.carbon_monoxide ?? "μg/m³",
            dust: u.dust ?? "μg/m³",
        },
    };
}

// NOAA solar equations (local, deterministic, zero network).
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

function julianDay(ms) {
    return ms / 86_400_000 + 2_440_587.5;
}

function solarAnglesAt(ms, latitude, longitude) {
    const jd = julianDay(ms);
    const t = (jd - 2_451_545.0) / 36_525;
    const l0 = (280.46646 + t * (36_000.76983 + 0.0003032 * t)) % 360;
    const m = 357.52911 + t * (35_999.05029 - 0.0001537 * t);
    const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
    const c =
        Math.sin(m * RAD) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
        Math.sin(2 * m * RAD) * (0.019993 - 0.000101 * t) +
        Math.sin(3 * m * RAD) * 0.000289;
    const trueLong = l0 + c;
    const omega = 125.04 - 1934.136 * t;
    const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
    const obliq0 =
        23 +
        (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
    const obliq = obliq0 + 0.00256 * Math.cos(omega * RAD);
    const decl = Math.asin(Math.sin(obliq * RAD) * Math.sin(lambda * RAD));

    const y = Math.tan((obliq / 2) * RAD) ** 2;
    const eqTimeMin =
        4 *
        DEG *
        (y * Math.sin(2 * l0 * RAD) -
            2 * e * Math.sin(m * RAD) +
            4 * e * y * Math.sin(m * RAD) * Math.cos(2 * l0 * RAD) -
            0.5 * y * y * Math.sin(4 * l0 * RAD) -
            1.25 * e * e * Math.sin(2 * m * RAD));

    const utcMinutes = (((ms % 86_400_000) + 86_400_000) % 86_400_000) / 60_000;
    const trueSolarMin =
        (((utcMinutes + eqTimeMin + 4 * longitude) % 1440) + 1440) % 1440;
    const hourAngleDeg = trueSolarMin / 4 - 180;

    const latRad = latitude * RAD;
    const haRad = hourAngleDeg * RAD;
    const cosZenith = Math.max(
        -1,
        Math.min(
            1,
            Math.sin(latRad) * Math.sin(decl) +
                Math.cos(latRad) * Math.cos(decl) * Math.cos(haRad),
        ),
    );
    const zenithRad = Math.acos(cosZenith);
    const elevationDeg = 90 - zenithRad * DEG;

    const sinZenith = Math.sin(zenithRad);
    let azimuthDeg = 0;
    if (sinZenith > 1e-6 && Math.cos(latRad) > 1e-6) {
        const cosAz = Math.max(
            -1,
            Math.min(
                1,
                (Math.sin(decl) - Math.sin(latRad) * cosZenith) /
                    (Math.cos(latRad) * sinZenith),
            ),
        );
        const az = Math.acos(cosAz) * DEG;
        azimuthDeg = hourAngleDeg > 0 ? (360 - az) % 360 : az;
    }

    return { decl, eqTimeMin, elevationDeg, azimuthDeg };
}

function eventPairUtc(dayStartMs, solarNoonMin, latitude, decl, zenithDeg) {
    const latRad = latitude * RAD;
    const cosHa =
        (Math.cos(zenithDeg * RAD) - Math.sin(latRad) * Math.sin(decl)) /
        (Math.cos(latRad) * Math.cos(decl));
    if (cosHa < -1)
        return { state: "always_above", startUtc: null, endUtc: null };
    if (cosHa > 1)
        return { state: "always_below", startUtc: null, endUtc: null };
    const haDeg = Math.acos(cosHa) * DEG;
    const deltaMin = haDeg * 4;
    return {
        state: "normal",
        startUtc: new Date(
            dayStartMs + (solarNoonMin - deltaMin) * 60_000,
        ).toISOString(),
        endUtc: new Date(
            dayStartMs + (solarNoonMin + deltaMin) * 60_000,
        ).toISOString(),
        durationMinutes: round(deltaMin * 2, 1),
    };
}

export function computeSunTimes({ latitude, longitude, date, timestamp }) {
    let refMs;
    if (timestamp) {
        refMs = Date.parse(timestamp);
        if (!Number.isFinite(refMs)) {
            throw new Error("Invalid ISO 8601 timestamp.");
        }
    }
    const dateStr =
        date ??
        (refMs !== undefined
            ? new Date(refMs).toISOString().slice(0, 10)
            : new Date().toISOString().slice(0, 10));

    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!match) throw new Error('Date must be in "YYYY-MM-DD" format.');
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const dayStartMs = Date.UTC(year, month - 1, day);
    const check = new Date(dayStartMs);
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() + 1 !== month ||
        check.getUTCDate() !== day
    ) {
        throw new Error(`Invalid calendar date "${dateStr}".`);
    }

    // Evaluate declination & equation of time near local solar noon.
    const roughNoonMs = dayStartMs + (720 - 4 * longitude) * 60_000;
    const noonAngles = solarAnglesAt(roughNoonMs, latitude, longitude);
    const solarNoonMin = 720 - 4 * longitude - noonAngles.eqTimeMin;
    const solarNoonMs = dayStartMs + solarNoonMin * 60_000;
    const exactNoon = solarAnglesAt(solarNoonMs, latitude, longitude);

    // Standard sunrise/sunset zenith = 90.833° (refraction + solar radius).
    const sun = eventPairUtc(
        dayStartMs,
        solarNoonMin,
        latitude,
        exactNoon.decl,
        90.833,
    );
    // Civil twilight zenith = 96°.
    const civil = eventPairUtc(
        dayStartMs,
        solarNoonMin,
        latitude,
        exactNoon.decl,
        96,
    );

    const posMs = refMs ?? solarNoonMs;
    const pos = solarAnglesAt(posMs, latitude, longitude);

    let polarState = "normal";
    let dayLengthMinutes = sun.durationMinutes ?? null;
    if (sun.state === "always_above") {
        polarState = "polar_day";
        dayLengthMinutes = 1440;
    } else if (sun.state === "always_below") {
        polarState = "polar_night";
        dayLengthMinutes = 0;
    }

    return {
        date: dateStr,
        latitude,
        longitude,
        polarState,
        solarNoonUtc: new Date(solarNoonMs).toISOString(),
        sunriseUtc: sun.startUtc,
        sunsetUtc: sun.endUtc,
        civilDawnUtc: civil.startUtc,
        civilDuskUtc: civil.endUtc,
        dayLengthMinutes,
        solarPosition: {
            atUtc: new Date(posMs).toISOString(),
            elevationDeg: round(pos.elevationDeg, 2),
            azimuthDeg: round(pos.azimuthDeg, 2),
            isDaylight: pos.elevationDeg > -0.833,
        },
    };
}

const TOOLS = [
    [
        "geocode_place",
        "Search cities, towns, and places worldwide by name using Open-Meteo Geocoding. Returns coordinates, elevation, timezone, population, and administrative regions.",
        {
            query: z
                .string()
                .trim()
                .min(2)
                .max(120)
                .describe(
                    "Place name to search (e.g. 'Berlin', 'Kyoto', 'Tehran').",
                ),
            country_code: countryCodeSchema
                .optional()
                .describe(
                    "Optional two-letter ISO country code filter (e.g. 'DE', 'JP').",
                ),
            language: z
                .string()
                .trim()
                .regex(
                    /^[a-z]{2}$/,
                    "Use a two-letter lowercase ISO 639-1 language code.",
                )
                .optional()
                .describe("Response language code (default 'en')."),
            limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .optional()
                .describe("Maximum results to return (1-20, default 5)."),
        },
        true,
        (args) => geocodePlace(args),
    ],
    [
        "lookup_postal_code",
        "Look up city, state/region, and coordinates for a postal or ZIP code across 60+ countries via Zippopotam.us.",
        {
            country_code: countryCodeSchema.describe(
                "Two-letter ISO 3166-1 alpha-2 country code (e.g. 'US', 'GB', 'DE', 'FR').",
            ),
            postal_code: z
                .string()
                .trim()
                .min(2)
                .max(20)
                .regex(
                    /^[A-Za-z0-9 -]+$/,
                    "Postal code may contain letters, digits, spaces, and hyphens.",
                )
                .describe(
                    "Postal or ZIP code to look up (e.g. '90210', 'SW1A', '10115').",
                ),
        },
        true,
        (args) => lookupPostalCode(args),
    ],
    [
        "get_elevation",
        "Get terrain elevation (meters and feet) for 1 to 50 latitude/longitude points via Open-Meteo Elevation, plus min, max, gain, and loss summary.",
        {
            points: z
                .array(
                    z.object({
                        latitude: latitudeSchema,
                        longitude: longitudeSchema,
                    }),
                )
                .min(1)
                .max(50)
                .describe("Ordered list of 1 to 50 coordinates."),
        },
        true,
        (args) => getElevation(args),
    ],
    [
        "air_quality",
        "Get current US and European AQI, UV index, and pollutant concentrations (PM2.5, PM10, ozone, NO2, SO2, CO, dust) for any coordinate via Open-Meteo Air Quality.",
        {
            latitude: latitudeSchema,
            longitude: longitudeSchema,
        },
        true,
        (args) => getAirQuality(args),
    ],
    [
        "sun_times",
        "Calculate sunrise, sunset, solar noon, civil twilight, day length, and solar elevation/azimuth for any coordinate and date using local NOAA solar equations.",
        {
            latitude: latitudeSchema,
            longitude: longitudeSchema,
            date: z
                .string()
                .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use "YYYY-MM-DD" format.')
                .optional()
                .describe(
                    'UTC calendar date in "YYYY-MM-DD" format (defaults to today UTC).',
                ),
            timestamp: z
                .string()
                .optional()
                .describe(
                    "Optional ISO 8601 UTC timestamp at which to compute solar elevation and azimuth.",
                ),
        },
        false,
        (args) => computeSunTimes(args),
    ],
];

const handler = createMcpHandler(
    () => {
        const server = new McpServer(
            { name: "geo-mcp", title: "Geo", version: "0.1.0" },
            { capabilities: { tools: {} } },
        );
        for (const [name, description, shape, openWorldHint, run] of TOOLS) {
            server.registerTool(
                name,
                {
                    description,
                    inputSchema: z.object(shape),
                    annotations: {
                        readOnlyHint: true,
                        openWorldHint,
                    },
                },
                async (args) => ({
                    content: [
                        { type: "text", text: JSON.stringify(await run(args)) },
                    ],
                }),
            );
        }
        return server;
    },
    { legacy: "stateless" },
);

// Private service binding only; Gen owns authentication, rate limits and batch rejection.
export default {
    fetch(request) {
        if (new URL(request.url).pathname !== "/")
            return new Response("Not found", { status: 404 });
        return handler.fetch(request);
    },
};
