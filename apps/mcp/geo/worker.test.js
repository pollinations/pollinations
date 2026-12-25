import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_geo_mcp_test";
const EXPECTED_TOOLS = [
    "convert_units",
    "dms_convert",
    "geohash_decode",
    "geohash_encode",
    "haversine",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "geo-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-geo-mcp.pollinations.ai"),
        {
            fetch: localFetch,
            requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
        },
    );
    await client.connect(transport);
    return client;
}

async function call(name, args) {
    const client = await connectClient();
    try {
        return await client.callTool({ name, arguments: args });
    } finally {
        await client.close();
    }
}

function text(result) {
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
}

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-geo-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-geo-mcp.pollinations.ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
    );
    assert.equal(unauthorized.status, 401);

    const client = await connectClient();
    try {
        const tools = (await client.listTools()).tools;
        assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
    } finally {
        await client.close();
    }
});

test("haversine computes distance and bearing", async () => {
    const result = text(
        await call("haversine", {
            from: { lat: 50.0755, lon: 14.4378 },
            to: { lat: 48.8566, lon: 2.3522 },
        }),
    );
    assert.ok(Math.abs(result.distanceKm - 885) < 3);
    assert.ok(result.initialBearingDeg > 250 && result.initialBearingDeg < 270);
});

test("geohash round-trips and rejects invalid characters", async () => {
    const encoded = text(
        await call("geohash_encode", { lat: 50.0755, lon: 14.4378, precision: 8 }),
    ).geohash;
    assert.equal(encoded.length, 8);
    const decoded = text(await call("geohash_decode", { geohash: encoded }));
    assert.ok(Math.abs(decoded.lat - 50.0755) < 0.001);
    assert.ok(Math.abs(decoded.lon - 14.4378) < 0.001);
    assert.ok(decoded.latError > 0);

    const bad = await call("geohash_decode", { geohash: "not!valid" });
    assert.equal(bad.isError, true);
});

test("dms_convert handles both directions", async () => {
    const dms = text(await call("dms_convert", { value: { lat: -33.8688, lon: 151.2093 } }));
    assert.equal(dms.latitude.hemisphere, "S");
    assert.equal(dms.longitude.hemisphere, "E");
    const decimal = text(
        await call("dms_convert", {
            value: { format: "dms_to_decimal", ...dms },
        }),
    );
    assert.ok(Math.abs(decimal.lat + 33.8688) < 0.001);
    assert.ok(Math.abs(decimal.lon - 151.2093) < 0.001);
});

test("convert_units handles length, temperature, data and rejects incompatible units", async () => {
    assert.equal(
        text(await call("convert_units", { value: 1, from: "mi", to: "km" })).value,
        1.609344,
    );
    assert.equal(
        text(await call("convert_units", { value: 100, from: "c", to: "f" })).value,
        212,
    );
    assert.equal(
        text(await call("convert_units", { value: 1, from: "GiB", to: "MiB" })).value,
        1024,
    );
    const bad = text(await call("convert_units", { value: 1, from: "kg", to: "km" }));
    assert.ok(bad.error);
});
