import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker, {
    computeSunTimes,
    geocodePlace,
    getAirQuality,
    getElevation,
    lookupPostalCode,
} from "./worker.js";

async function clientFor(t, modern = false) {
    const client = new Client(
        { name: "geo-tests", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://geo.internal/"), {
            requestInit: {
                headers: {
                    Authorization: "Bearer test-not-a-real-key",
                    Cookie: "test=not-a-real-cookie",
                },
            },
            fetch: (input, init) =>
                worker.fetch(
                    input instanceof Request ? input : new Request(input, init),
                ),
        }),
    );
    t.after(() => client.close());
    return client;
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

test("private Worker and public-internet routing", () => {
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
    );
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.ok(
        config.compatibility_flags.includes("global_fetch_strictly_public"),
    );
});

test("rejects non-root paths with 404", async () => {
    const res = await worker.fetch(new Request("https://geo.internal/health"));
    assert.equal(res.status, 404);
});

for (const modern of [false, true]) {
    test(`real stateless MCP protocol: ${modern ? "modern" : "legacy"}`, async (t) => {
        const client = await clientFor(t, modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((x) => x.name).sort(), [
            "air_quality",
            "geocode_place",
            "get_elevation",
            "lookup_postal_code",
            "sun_times",
        ]);
        for (const tool of tools) {
            assert.equal(tool.annotations.readOnlyHint, true);
        }
        assert.deepEqual(
            tools
                .filter((x) => x.annotations.openWorldHint !== false)
                .map((x) => x.name)
                .sort(),
            [
                "air_quality",
                "geocode_place",
                "get_elevation",
                "lookup_postal_code",
            ],
        );

        const response = await client.callTool({
            name: "sun_times",
            arguments: {
                latitude: 0,
                longitude: 0,
                date: "2026-03-20",
            },
        });
        assert.equal(response.isError, undefined);
        const parsed = JSON.parse(response.content[0].text);
        assert.equal(parsed.polarState, "normal");
        assert.ok(
            parsed.dayLengthMinutes > 715 && parsed.dayLengthMinutes < 735,
        );
    });
}

test("geocodePlace formats results and passes countryCode filter", async () => {
    let seenUrl = "";
    const mockFetch = async (url) => {
        seenUrl = url;
        return jsonResponse({
            results: [
                {
                    name: "Tehran",
                    country: "Iran",
                    country_code: "IR",
                    admin1: "Tehran",
                    admin2: "Tehran County",
                    latitude: 35.69439,
                    longitude: 51.42151,
                    elevation: 1178.4,
                    timezone: "Asia/Tehran",
                    population: 7153309,
                    feature_code: "PPLC",
                    postcodes: ["11369"],
                },
            ],
        });
    };

    const res = await geocodePlace(
        { query: "Tehran", country_code: "IR", language: "en", limit: 3 },
        mockFetch,
    );
    const parsedUrl = new URL(seenUrl);
    assert.equal(parsedUrl.hostname, "geocoding-api.open-meteo.com");
    assert.equal(parsedUrl.searchParams.get("name"), "Tehran");
    assert.equal(parsedUrl.searchParams.get("countryCode"), "IR");
    assert.equal(parsedUrl.searchParams.get("count"), "3");
    assert.equal(res.count, 1);
    assert.equal(res.results[0].name, "Tehran");
    assert.equal(res.results[0].timezone, "Asia/Tehran");
    assert.equal(res.results[0].elevationMeters, 1178.4);
});

test("geocodePlace handles empty results and 429 rate limit", async () => {
    const empty = await geocodePlace({ query: "XyzzyNoSuchPlace" }, async () =>
        jsonResponse({}),
    );
    assert.equal(empty.count, 0);
    assert.deepEqual(empty.results, []);

    await assert.rejects(
        () =>
            geocodePlace(
                { query: "Berlin" },
                async () => new Response("slow down", { status: 429 }),
            ),
        /rate limited/i,
    );
});

test("lookupPostalCode parses places and handles 404 cleanly", async () => {
    const found = await lookupPostalCode(
        { country_code: "US", postal_code: "90210" },
        async (url) => {
            assert.equal(url, "https://api.zippopotam.us/us/90210");
            return jsonResponse({
                country: "United States",
                "country abbreviation": "US",
                "post code": "90210",
                places: [
                    {
                        "place name": "Beverly Hills",
                        state: "California",
                        "state abbreviation": "CA",
                        latitude: "34.0901",
                        longitude: "-118.4065",
                    },
                ],
            });
        },
    );
    assert.equal(found.found, true);
    assert.equal(found.places[0].name, "Beverly Hills");
    assert.equal(found.places[0].latitude, 34.0901);
    assert.equal(found.places[0].longitude, -118.4065);

    const missing = await lookupPostalCode(
        { country_code: "US", postal_code: "00000" },
        async () => new Response("{}", { status: 404 }),
    );
    assert.equal(missing.found, false);
    assert.deepEqual(missing.places, []);
});

test("getElevation computes feet and elevation profile gain/loss", async () => {
    const res = await getElevation(
        {
            points: [
                { latitude: 35.69, longitude: 51.42 },
                { latitude: 35.75, longitude: 51.42 },
                { latitude: 35.8, longitude: 51.42 },
            ],
        },
        async (url) => {
            const u = new URL(url);
            assert.equal(u.searchParams.get("latitude"), "35.69,35.75,35.8");
            return jsonResponse({ elevation: [1100, 1450, 1300] });
        },
    );
    assert.equal(res.count, 3);
    assert.equal(res.points[0].elevationMeters, 1100);
    assert.equal(res.points[0].elevationFeet, 3608.9);
    assert.deepEqual(res.summary, {
        minMeters: 1100,
        maxMeters: 1450,
        elevationGainMeters: 350,
        elevationLossMeters: 150,
    });
});

test("getAirQuality maps AQI and UV categories", async () => {
    const res = await getAirQuality(
        { latitude: 35.6944, longitude: 51.4215 },
        async (url) => {
            const u = new URL(url);
            assert.equal(u.hostname, "air-quality-api.open-meteo.com");
            return jsonResponse({
                latitude: 35.7,
                longitude: 51.4,
                timezone: "Asia/Tehran",
                elevation: 1183,
                current: {
                    time: "2026-12-29T12:00",
                    us_aqi: 82,
                    european_aqi: 48,
                    pm2_5: 26.5,
                    pm10: 44.2,
                    ozone: 61.0,
                    nitrogen_dioxide: 28.4,
                    sulphur_dioxide: 9.1,
                    carbon_monoxide: 410.0,
                    uv_index: 6.4,
                    dust: 12.0,
                },
                current_units: {
                    pm2_5: "μg/m³",
                    pm10: "μg/m³",
                },
            });
        },
    );
    assert.equal(res.usAqi, 82);
    assert.equal(res.usAqiCategory, "Moderate");
    assert.equal(res.europeanAqi, 48);
    assert.equal(res.europeanAqiCategory, "Moderate");
    assert.equal(res.uvIndex, 6.4);
    assert.equal(res.uvCategory, "High");
    assert.equal(res.pollutants.pm2_5, 26.5);
});

test("computeSunTimes handles equinox, summer solstice, polar day/night, and validation", () => {
    const londonSummer = computeSunTimes({
        latitude: 51.5074,
        longitude: -0.1278,
        date: "2026-06-21",
    });
    assert.equal(londonSummer.polarState, "normal");
    // London summer solstice day length is ~16h 38m (990-1005 min)
    assert.ok(
        londonSummer.dayLengthMinutes > 985 &&
            londonSummer.dayLengthMinutes < 1010,
    );
    assert.ok(londonSummer.solarPosition.elevationDeg > 60);
    assert.equal(londonSummer.solarPosition.isDaylight, true);

    const tromsoSummer = computeSunTimes({
        latitude: 69.6492,
        longitude: 18.9553,
        date: "2026-06-21",
    });
    assert.equal(tromsoSummer.polarState, "polar_day");
    assert.equal(tromsoSummer.dayLengthMinutes, 1440);
    assert.equal(tromsoSummer.sunriseUtc, null);

    const tromsoWinter = computeSunTimes({
        latitude: 69.6492,
        longitude: 18.9553,
        date: "2026-12-21",
    });
    assert.equal(tromsoWinter.polarState, "polar_night");
    assert.equal(tromsoWinter.dayLengthMinutes, 0);
    assert.equal(tromsoWinter.solarPosition.isDaylight, false);

    const midnight = computeSunTimes({
        latitude: 51.5074,
        longitude: 0,
        timestamp: "2026-03-20T00:00:00Z",
    });
    assert.equal(midnight.date, "2026-03-20");
    assert.equal(midnight.solarPosition.isDaylight, false);
    assert.ok(midnight.solarPosition.elevationDeg < -30);

    assert.throws(
        () =>
            computeSunTimes({ latitude: 0, longitude: 0, date: "2026-02-30" }),
        /Invalid calendar date/,
    );
});
