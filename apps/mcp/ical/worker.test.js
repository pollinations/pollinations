import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_ical_mcp_test";
const EXPECTED_TOOLS = ["ical_create", "ical_parse", "ical_upcoming"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "ical-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-ical-mcp.pollinations.ai"),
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

const SAMPLE = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:past-1",
    "DTSTART:20200101T100000Z",
    "DTEND:20200101T110000Z",
    "SUMMARY:Old event",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:future-1",
    "DTSTART:20270101T100000Z",
    "DTEND:20270101T110000Z",
    "SUMMARY:Planning\\, Q1\\; review",
    "LOCATION:Office\\, Room 2",
    "DESCRIPTION:Long line that was fold",
    " ed across lines",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
].join("\r\n");

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-ical-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-ical-mcp.pollinations.ai", {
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

test("ical_parse unfolds lines and unescapes text", async () => {
    const result = text(await call("ical_parse", { ical: SAMPLE }));
    assert.equal(result.count, 2);
    const future = result.events.find((e) => e.UID === "future-1");
    assert.equal(future.SUMMARY, "Planning, Q1; review");
    assert.equal(future.LOCATION, "Office, Room 2");
    assert.equal(future.DESCRIPTION, "Long line that was folded across lines");

    const bad = text(await call("ical_parse", { ical: "not ical" }));
    assert.ok(bad.error);
});

test("ical_create round-trips through ical_parse", async () => {
    const created = text(
        await call("ical_create", {
            events: [
                {
                    summary: "Dentist, checkup",
                    start: "2027-01-05T09:30:00Z",
                    end: "2027-01-05T10:00:00Z",
                    location: "Clinic",
                    uid: "fixed-uid-1",
                },
                { summary: "Holiday", start: "2027-12-25" },
            ],
        }),
    );
    assert.match(created.ical, /^BEGIN:VCALENDAR\r\n/);
    assert.match(created.ical, /VERSION:2\.0/);
    assert.match(created.ical, /DTSTART;VALUE=DATE:20271225/);
    assert.match(created.ical, /SUMMARY:Dentist\\, checkup/);

    const parsed = text(await call("ical_parse", { ical: created.ical }));
    assert.equal(parsed.count, 2);
    assert.equal(parsed.events[0].UID, "fixed-uid-1");
    assert.equal(parsed.events[0].SUMMARY, "Dentist, checkup");
    assert.equal(parsed.events[0].DTSTART, "20270105T093000Z");
});

test("ical_upcoming filters past events and sorts by start", async () => {
    const result = text(
        await call("ical_upcoming", {
            ical: SAMPLE,
            now: "2026-12-25T00:00:00Z",
        }),
    );
    assert.equal(result.count, 1);
    assert.equal(result.events[0].UID, "future-1");
});
