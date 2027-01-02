import { z } from "zod";
import { getJson } from "../fetch.js";

const EONET_EVENTS = "https://eonet.gsfc.nasa.gov/api/v3/events";
const CATEGORY = /^[A-Za-z][A-Za-z0-9]*$/;

function cleanText(value) {
    if (typeof value !== "string") return null;
    const text = value.replace(/\s+/g, " ").trim();
    return text || null;
}

function httpUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:"
            ? url.href
            : null;
    } catch {
        return null;
    }
}

function latestGeometry(geometry) {
    const entries = Array.isArray(geometry)
        ? geometry.filter((entry) => entry && typeof entry === "object")
        : [];
    let latest = null;
    let latestTime = -Infinity;
    for (const entry of entries) {
        const time = Date.parse(entry.date ?? "");
        if (Number.isFinite(time) && time >= latestTime) {
            latest = entry;
            latestTime = time;
        }
    }
    if (!latest) latest = entries.at(-1) ?? null;
    if (!latest) return null;
    return {
        date: typeof latest.date === "string" ? latest.date : null,
        type: typeof latest.type === "string" ? latest.type : null,
        coordinates: latest.coordinates ?? null,
        magnitudeValue: Number.isFinite(latest.magnitudeValue)
            ? latest.magnitudeValue
            : null,
        magnitudeUnit:
            typeof latest.magnitudeUnit === "string"
                ? latest.magnitudeUnit
                : null,
    };
}

function formatEvent(event) {
    const categories = (Array.isArray(event.categories) ? event.categories : [])
        .filter((entry) => entry && typeof entry.id === "string")
        .slice(0, 10)
        .map((entry) => ({
            id: entry.id,
            title: cleanText(entry.title),
        }));
    const sources = (Array.isArray(event.sources) ? event.sources : [])
        .map((entry) => ({
            id: cleanText(entry?.id),
            url: httpUrl(entry?.url),
        }))
        .filter((entry) => entry.url)
        .slice(0, 10);
    return {
        id: typeof event.id === "string" ? event.id : null,
        title: cleanText(event.title),
        categories,
        latestGeometry: latestGeometry(event.geometry),
        sources,
        link: httpUrl(event.link),
    };
}

export const naturalEventTools = [
    [
        "natural_events",
        "List natural events tracked by NASA's Earth Observatory Natural Event Tracker (EONET): wildfires, severe storms, volcanoes, floods, icebergs and more. Filter by status, lookback window and optional category id. Returns compact events with the latest reported geometry, magnitude, categories, source links and the EONET API record. This is an event tracker, not a news search or official safety warning.",
        z.object({
            status: z
                .enum(["open", "closed", "all"])
                .default("open")
                .describe(
                    "open for active events, closed for ended events, all for both",
                ),
            days: z
                .number()
                .int()
                .min(1)
                .max(365)
                .default(30)
                .describe("Look back this many days (1-365)"),
            limit: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe("Maximum events to return (1-50)"),
            category: z
                .string()
                .trim()
                .min(1)
                .max(40)
                .regex(
                    CATEGORY,
                    "Use an EONET category id such as wildfires or severeStorms.",
                )
                .optional()
                .describe(
                    "Optional EONET category id, e.g. wildfires, severeStorms, volcanoes, floods, seaLakeIce",
                ),
        }),
        async ({ status, days, limit, category }) => {
            const url = new URL(EONET_EVENTS);
            url.searchParams.set("status", status);
            url.searchParams.set("days", String(days));
            url.searchParams.set("limit", String(limit));
            if (category) url.searchParams.set("category", category);
            const data = await getJson(url.href, AbortSignal.timeout(10_000));
            if (!Array.isArray(data?.events))
                throw new Error(
                    "NASA EONET returned an unexpected response; try again later.",
                );
            const events = data.events.slice(0, limit).map(formatEvent);
            return { count: events.length, events };
        },
    ],
];
