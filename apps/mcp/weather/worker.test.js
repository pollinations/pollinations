import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { geocode, weatherDescription, weatherTools } from "./tools/weather.js";
import worker from "./worker.js";

// Canned Open-Meteo responses (shapes copied from the live API, values fixed).
const GEOCODE_CAIRO = {
    results: [
        {
            id: 360630,
            name: "Cairo",
            latitude: 30.06263,
            longitude: 31.24967,
            country: "Egypt",
            admin1: "Cairo Governorate",
            timezone: "Africa/Cairo",
        },
    ],
};
const FORECAST_CAIRO = {
    latitude: 30.06,
    longitude: 31.25,
    timezone: "Africa/Cairo",
    current: {
        time: "2026-12-01T03:00",
        temperature_2m: 14.6,
        relative_humidity_2m: 64,
        apparent_temperature: 13.9,
        wind_speed_10m: 9.4,
        weather_code: 2,
    },
    daily: {
        time: ["2026-12-01", "2026-12-02", "2026-12-03"],
        weather_code: [2, 3, 1],
        temperature_2m_max: [21.9, 20.5, 19.4],
        temperature_2m_min: [12.1, 11.8, 10.9],
        precipitation_probability_max: [5, 10, 0],
    },
};

function stubFetch(t) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.includes("geocoding-api.open-meteo.com")) {
            return Response.json(
                url.includes("name=Nowhere") ? { results: [] } : GEOCODE_CAIRO,
            );
        }
        if (url.includes("api.open-meteo.com")) {
            return Response.json(FORECAST_CAIRO);
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    t.after(() => {
        globalThis.fetch = realFetch;
    });
}

async function clientFor(t, modern = false) {
    const client = new Client(
        { name: "weather-tests", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(
            new URL("https://weather.internal/"),
            {
                requestInit: {
                    headers: {
                        Authorization: "Bearer test-key",
                    },
                },
                fetch: (input, init) =>
                    worker.fetch(
                        input instanceof Request
                            ? input
                            : new Request(input, init),
                    ),
            },
        ),
    );
    t.after(() => client.close());
    return client;
}

test("private Worker and public-internet routing", () => {
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    for (const x of [config, config.env.staging]) {
        assert.equal(x.workers_dev, false);
        assert.equal(x.preview_urls, false);
        assert.deepEqual(x.routes, []);
    }
    assert.ok(
        config.compatibility_flags.includes("global_fetch_strictly_public"),
    );
});

for (const modern of [false, true])
    test(`real stateless MCP protocol: ${modern ? "modern" : "legacy"}`, async (t) => {
        stubFetch(t);
        const client = await clientFor(t, modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((x) => x.name).sort(), [
            "weather_current",
            "weather_forecast",
        ]);
        // Both tools reach the open world.
        assert.deepEqual(
            tools
                .filter((x) => x.annotations.openWorldHint !== false)
                .map((x) => x.name)
                .sort(),
            ["weather_current", "weather_forecast"],
        );
        const response = await client.callTool({
            name: "weather_current",
            arguments: { place: "Cairo" },
        });
        assert.notEqual(response.isError, true);
        const result = JSON.parse(response.content[0].text);
        assert.equal(result.name, "Cairo");
        assert.equal(result.country, "Egypt");
        assert.equal(result.current.temperature_c, 14.6);
        assert.equal(result.current.weather, "Partly cloudy");
        assert.equal(result.today.high_c, 21.9);
        assert.equal(result.source, "Weather data by Open-Meteo.com");
    });

test("forecast returns one day per requested day", async (t) => {
    stubFetch(t);
    const run = Object.fromEntries(
        weatherTools.map(([name, , , run]) => [name, run]),
    );
    const result = await run.weather_forecast({ place: "Cairo", days: 2 });
    assert.equal(result.days.length, 2);
    assert.deepEqual(
        result.days.map((d) => d.date),
        ["2026-12-01", "2026-12-02"],
    );
    assert.equal(result.days[1].weather, "Overcast");
});

test("WMO weather codes map to plain descriptions", () => {
    assert.equal(weatherDescription(0), "Clear sky");
    assert.equal(weatherDescription(2), "Partly cloudy");
    assert.equal(weatherDescription(95), "Thunderstorm");
    assert.equal(weatherDescription(999), "Unknown weather code 999");
});

test("unknown place and missing location both fail clearly", async (t) => {
    stubFetch(t);
    await assert.rejects(geocode("Nowhere"), /No place found for "Nowhere"/);
    const run = Object.fromEntries(
        weatherTools.map(([name, , , run]) => [name, run]),
    );
    await assert.rejects(
        run.weather_current({}),
        /Give a "place" name, or both "latitude" and "longitude"/,
    );
});
