import { z } from "zod";

// Geohash: a hierarchical grid where every character halves the cell again,
// so agents can bucket coordinates, deduplicate nearby points and build
// map links without a geometry library. Classic Gustavo Niemeyer base32
// scheme, the one every geohash consumer expects.
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
const MAX_PRECISION = 12;

// The cell a geohash names is a rectangle; the decoded center is the middle
// of that rectangle, not the original point. Callers who need the point back
// re-encode the center and get the same geohash, which the round-trip test
// pins.
function encode(latitude, longitude, precision) {
    let latMin = -90;
    let latMax = 90;
    let lonMin = -180;
    let lonMax = 180;
    let isLon = true;
    let bits = 0;
    let cell = 0;
    let hash = "";
    while (hash.length < precision) {
        if (isLon) {
            const mid = (lonMin + lonMax) / 2;
            if (longitude >= mid) {
                cell = (cell << 1) + 1;
                lonMin = mid;
            } else {
                cell <<= 1;
                lonMax = mid;
            }
        } else {
            const mid = (latMin + latMax) / 2;
            if (latitude >= mid) {
                cell = (cell << 1) + 1;
                latMin = mid;
            } else {
                cell <<= 1;
                latMax = mid;
            }
        }
        isLon = !isLon;
        bits += 1;
        if (bits === 5) {
            hash += BASE32[cell];
            bits = 0;
            cell = 0;
        }
    }
    return hash;
}

function decode(hash) {
    const normalized = hash.toLowerCase();
    let latMin = -90;
    let latMax = 90;
    let lonMin = -180;
    let lonMax = 180;
    let isLon = true;
    for (const ch of normalized) {
        const cell = BASE32.indexOf(ch);
        for (let bit = 4; bit >= 0; bit -= 1) {
            const set = (cell >> bit) & 1;
            if (isLon) {
                const mid = (lonMin + lonMax) / 2;
                if (set) lonMin = mid;
                else lonMax = mid;
            } else {
                const mid = (latMin + latMax) / 2;
                if (set) latMin = mid;
                else latMax = mid;
            }
            isLon = !isLon;
        }
    }
    return {
        latitudeCenter: (latMin + latMax) / 2,
        longitudeCenter: (lonMin + lonMax) / 2,
        south: latMin,
        north: latMax,
        west: lonMin,
        east: lonMax,
    };
}

export const geohashTools = [
    [
        "geohash_encode",
        "Encode a latitude/longitude pair into a geohash, the hierarchical base32 grid string used for geospatial bucketing, nearby-point deduplication and map links. Higher precision means a smaller cell: 5 characters is roughly 5 km by 5 km, 8 is tens of meters, 12 is centimeters. The encoding is the classic scheme shared by every geohash library and site, so 'u4pruydqqvj' means the same thing everywhere. Coordinates are degrees, latitude within [-90, 90], longitude within [-180, 180]. The result names the cell containing the point; use geohash_decode when you have a hash and need coordinates back.",
        {
            latitude: z
                .number()
                .min(-90)
                .max(90)
                .describe("Latitude in degrees, for example 57.64911."),
            longitude: z
                .number()
                .min(-180)
                .max(180)
                .describe("Longitude in degrees, for example 10.40744."),
            precision: z
                .number()
                .int()
                .min(1)
                .max(MAX_PRECISION)
                .describe(
                    "Geohash length in characters, 1 to 12; more characters mean a smaller cell.",
                ),
        },
        ({ latitude, longitude, precision }) => ({
            geohash: encode(latitude, longitude, precision),
            precision,
        }),
    ],
    [
        "geohash_decode",
        "Decode a geohash back into coordinates: the center of its cell in latitude/longitude degrees, plus the cell's bounding rectangle as south/west/north/east bounds. Remember the geohash names a cell, not a point — anything inside those bounds shares the hash, so compare centers only for coarse work and use the bounds when exact containment matters. Input is case-insensitive and must be 1 to 12 characters of the geohash base32 alphabet (digits plus b-z without a, i, l, o).",
        {
            geohash: z
                .string()
                .regex(/^[0-9bcdefghjkmnpqrstuvwxyz]{1,12}$/i)
                .describe("A geohash string, for example 'u4pruydqqvj'."),
        },
        ({ geohash }) => {
            const decoded = decode(geohash);
            return {
                geohash: geohash.toLowerCase(),
                precision: geohash.length,
                latitude_center: decoded.latitudeCenter,
                longitude_center: decoded.longitudeCenter,
                bounds: {
                    south: decoded.south,
                    west: decoded.west,
                    north: decoded.north,
                    east: decoded.east,
                },
            };
        },
    ],
];
