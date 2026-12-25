import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const EARTH_RADIUS_KM = 6371.0088;
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function haversine(a, b) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    const distanceKm = 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x =
        Math.cos(lat1) * Math.sin(lat2) -
        Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    const bearing = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    return {
        distanceKm: Number(distanceKm.toFixed(3)),
        distanceMiles: Number((distanceKm / 1.609344).toFixed(3)),
        initialBearingDeg: Number(bearing.toFixed(2)),
    };
}

function geohashEncode(lat, lon, precision = 9) {
    let latMin = -90;
    let latMax = 90;
    let lonMin = -180;
    let lonMax = 180;
    let hash = "";
    let bit = 0;
    let ch = 0;
    let even = true;
    while (hash.length < precision) {
        if (even) {
            const mid = (lonMin + lonMax) / 2;
            if (lon >= mid) {
                ch = (ch << 1) | 1;
                lonMin = mid;
            } else {
                ch <<= 1;
                lonMax = mid;
            }
        } else {
            const mid = (latMin + latMax) / 2;
            if (lat >= mid) {
                ch = (ch << 1) | 1;
                latMin = mid;
            } else {
                ch <<= 1;
                latMax = mid;
            }
        }
        even = !even;
        if (++bit === 5) {
            hash += BASE32[ch];
            bit = 0;
            ch = 0;
        }
    }
    return hash;
}

function geohashDecode(hash) {
    let latMin = -90;
    let latMax = 90;
    let lonMin = -180;
    let lonMax = 180;
    let even = true;
    for (const c of hash.toLowerCase()) {
        const index = BASE32.indexOf(c);
        if (index < 0) throw new Error(`Invalid geohash character: ${c}`);
        for (let mask = 16; mask > 0; mask >>= 1) {
            if (even) {
                const mid = (lonMin + lonMax) / 2;
                if (index & mask) lonMin = mid;
                else lonMax = mid;
            } else {
                const mid = (latMin + latMax) / 2;
                if (index & mask) latMin = mid;
                else latMax = mid;
            }
            even = !even;
        }
    }
    return {
        lat: Number(((latMin + latMax) / 2).toFixed(7)),
        lon: Number(((lonMin + lonMax) / 2).toFixed(7)),
        latError: Number(((latMax - latMin) / 2).toFixed(7)),
        lonError: Number(((lonMax - lonMin) / 2).toFixed(7)),
    };
}

function toDms(value, positive, negative) {
    const hemi = value < 0 ? negative : positive;
    let rest = Math.abs(value);
    const degrees = Math.floor(rest);
    rest = (rest - degrees) * 60;
    const minutes = Math.floor(rest);
    const seconds = Number(((rest - minutes) * 60).toFixed(3));
    return { degrees, minutes, seconds, hemisphere: hemi };
}

function fromDms({ degrees, minutes = 0, seconds = 0, hemisphere }) {
    const sign = ["S", "W", "-"].includes(String(hemisphere ?? "").toUpperCase())
        ? -1
        : 1;
    return sign * (Math.abs(degrees) + minutes / 60 + seconds / 3600);
}

// Exact factors to a canonical unit for each dimension.
const UNITS = {
    length: {
        m: 1,
        meter: 1,
        meters: 1,
        km: 1000,
        kilometer: 1000,
        kilometers: 1000,
        cm: 0.01,
        mm: 0.001,
        mi: 1609.344,
        mile: 1609.344,
        miles: 1609.344,
        ft: 0.3048,
        foot: 0.3048,
        feet: 0.3048,
        in: 0.0254,
        inch: 0.0254,
        inches: 0.0254,
        nmi: 1852,
    },
    mass: {
        kg: 1,
        kilogram: 1,
        kilograms: 1,
        g: 0.001,
        gram: 0.001,
        grams: 0.001,
        mg: 0.000001,
        lb: 0.45359237,
        pound: 0.45359237,
        pounds: 0.45359237,
        oz: 0.028349523125,
        ounce: 0.028349523125,
        ounces: 0.028349523125,
    },
    temperature: { c: "c", celsius: "c", f: "f", fahrenheit: "f", k: "k", kelvin: "k" },
    speed: {
        "m/s": 1,
        "km/h": 1 / 3.6,
        mph: 0.44704,
        knot: 1852 / 3600,
        knots: 1852 / 3600,
    },
    data: {
        b: 1,
        byte: 1,
        bytes: 1,
        kb: 1000,
        mb: 1000 ** 2,
        gb: 1000 ** 3,
        tb: 1000 ** 4,
        kib: 1024,
        mib: 1024 ** 2,
        gib: 1024 ** 3,
        tib: 1024 ** 4,
    },
};

function convertUnits(value, from, to) {
    const key = (u) => String(u).trim().toLowerCase();
    const a = key(from);
    const b = key(to);
    for (const [dimension, units] of Object.entries(UNITS)) {
        if (!(a in units) || !(b in units)) continue;
        if (dimension === "temperature") {
            const toC = (v, u) =>
                units[u] === "f"
                    ? ((v - 32) * 5) / 9
                    : units[u] === "k"
                      ? v - 273.15
                      : v;
            const fromC = (v, u) =>
                units[u] === "f"
                    ? (v * 9) / 5 + 32
                    : units[u] === "k"
                      ? v + 273.15
                      : v;
            return { dimension, value: Number(fromC(toC(value, a), b).toFixed(10)) };
        }
        if (units[a] === units[b]) {
            return { dimension, value };
        }
        return {
            dimension,
            value: Number(((value * units[a]) / units[b]).toFixed(10)),
        };
    }
    throw new Error(`Unsupported or incompatible units: ${from} -> ${to}`);
}

const latSchema = z.number().min(-90).max(90);
const lonSchema = z.number().min(-180).max(180);

function buildServer() {
    const server = new McpServer(
        { name: "geo-mcp", title: "Geo & Units MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "haversine",
        {
            description:
                "Great-circle distance (km and miles) and initial bearing between two WGS84 coordinates.",
            inputSchema: z.object({
                from: z.object({ lat: latSchema, lon: lonSchema }),
                to: z.object({ lat: latSchema, lon: lonSchema }),
            }),
        },
        async ({ from, to }) => json(haversine(from, to)),
    );

    server.registerTool(
        "geohash_encode",
        {
            description:
                "Encode a latitude/longitude into a base32 geohash (precision 1-12).",
            inputSchema: z.object({
                lat: latSchema,
                lon: lonSchema,
                precision: z.number().int().min(1).max(12).optional(),
            }),
        },
        async ({ lat, lon, precision }) =>
            json({ geohash: geohashEncode(lat, lon, precision ?? 9) }),
    );

    server.registerTool(
        "geohash_decode",
        {
            description:
                "Decode a geohash to its center coordinates and half-cell error.",
            inputSchema: z.object({ geohash: z.string().min(1).max(12) }),
        },
        async ({ geohash }) => json(geohashDecode(geohash)),
    );

    server.registerTool(
        "dms_convert",
        {
            description:
                "Convert decimal degrees to degrees/minutes/seconds or DMS to decimal degrees.",
            inputSchema: z.object({
                value: z.union([
                    z.object({
                        lat: latSchema,
                        lon: lonSchema,
                        format: z.literal("decimal_to_dms").optional(),
                    }),
                    z.object({
                        latitude: z.object({
                            degrees: z.number().min(0).max(90),
                            minutes: z.number().min(0).max(60).optional(),
                            seconds: z.number().min(0).max(60).optional(),
                            hemisphere: z.enum(["N", "S"]),
                        }),
                        longitude: z.object({
                            degrees: z.number().min(0).max(180),
                            minutes: z.number().min(0).max(60).optional(),
                            seconds: z.number().min(0).max(60).optional(),
                            hemisphere: z.enum(["E", "W"]),
                        }),
                        format: z.literal("dms_to_decimal"),
                    }),
                ]),
            }),
        },
        async ({ value }) => {
            if (value.format === "dms_to_decimal") {
                return json({
                    lat: fromDms(value.latitude),
                    lon: fromDms(value.longitude),
                });
            }
            return json({
                latitude: toDms(value.lat, "N", "S"),
                longitude: toDms(value.lon, "E", "W"),
            });
        },
    );

    server.registerTool(
        "convert_units",
        {
            description:
                "Convert exact units of length, mass, temperature, speed and data size (SI, imperial, binary).",
            inputSchema: z.object({
                value: z.number(),
                from: z.string().min(1).max(32),
                to: z.string().min(1).max(32),
            }),
        },
        async ({ value, from, to }) => {
            try {
                return json(convertUnits(value, from, to));
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid conversion" });
            }
        },
    );

    return server;
}

const mcpHandler = createMcpHandler(() => buildServer(), {
    legacy: "stateless",
    onerror: () => console.error("MCP transport failed"),
});

function readBearerToken(request) {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;
    const [scheme, token] = authorization.trim().split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;
    return token;
}

export default {
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health" && request.method === "GET") {
            return Response.json({
                name: "geo-mcp",
                transport: "streamable-http",
                endpoint: "/",
                stateless: true,
            });
        }
        if (url.pathname !== "/") return new Response("Not found", { status: 404 });
        const token = readBearerToken(request);
        if (!token) {
            return Response.json(
                { error: "unauthorized", message: "Send a Pollinations API key as a bearer token." },
                { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="gen.pollinations.ai"' } },
            );
        }
        const body = await readMcpRequestBody(request, readRequestBody);
        if (body instanceof Response) return body;
        return mcpHandler.fetch(request, {
            ...body,
            authInfo: { token, clientId: "pollinations-api-key", scopes: [] },
        });
    },
};
