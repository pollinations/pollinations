import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_EVENTS = 200;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function unfold(text) {
    return text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .reduce((lines, line) => {
            if (/^[ \t]/.test(line) && lines.length) {
                lines[lines.length - 1] += line.slice(1);
            } else {
                lines.push(line);
            }
            return lines;
        }, []);
}

function unescapeText(value) {
    return value
        .replace(/\\n/i, "\n")
        .replace(/\\,/g, ",")
        .replace(/\\;/g, ";")
        .replace(/\\\\/g, "\\");
}

function escapeText(value) {
    return String(value)
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/\r?\n/g, "\\n");
}

function parseIcalDate(value) {
    const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    if (dateOnly) {
        return new Date(
            Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])),
        );
    }
    const dateTime =
        /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(value);
    if (dateTime) {
        return new Date(
            Date.UTC(
                Number(dateTime[1]),
                Number(dateTime[2]) - 1,
                Number(dateTime[3]),
                Number(dateTime[4]),
                Number(dateTime[5]),
                Number(dateTime[6]),
            ),
        );
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseEvents(text) {
    const lines = unfold(text);
    if (!lines.some((line) => line.trim() === "BEGIN:VCALENDAR")) {
        throw new Error("Not an iCalendar document (missing BEGIN:VCALENDAR)");
    }
    const events = [];
    let current = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line === "BEGIN:VEVENT") {
            current = {};
            continue;
        }
        if (line === "END:VEVENT" && current) {
            events.push(current);
            current = null;
            continue;
        }
        if (!current) continue;
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const key = line.slice(0, colon).split(";")[0].toUpperCase();
        const value = unescapeText(line.slice(colon + 1));
        if (key in current) {
            current[key] = Array.isArray(current[key])
                ? [...current[key], value]
                : [current[key], value];
        } else {
            current[key] = value;
        }
    }
    return events;
}

/** Returns the `:value` or `;VALUE=DATE:value` suffix for a date property. */
function formatIcalDate(value) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return `;VALUE=DATE:${value.replaceAll("-", "")}`;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
    const pad = (n) => String(n).padStart(2, "0");
    const basic =
        `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
        `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return `:${basic}`;
}

function foldLine(line) {
    const out = [];
    let rest = line;
    while (rest.length > 75) {
        out.push(rest.slice(0, 73));
        rest = ` ${rest.slice(73)}`;
    }
    out.push(rest);
    return out.join("\r\n");
}

function buildIcal(events) {
    const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Pollinations//iCal MCP//EN",
    ];
    const stamp = formatIcalDate(new Date().toISOString());
    for (const event of events) {
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:${event.uid || `${crypto.randomUUID()}@pollinations-ai`}`);
        lines.push(`DTSTAMP${stamp}`);
        lines.push(`DTSTART${formatIcalDate(event.start)}`);
        if (event.end) lines.push(`DTEND${formatIcalDate(event.end)}`);
        lines.push(`SUMMARY:${escapeText(event.summary)}`);
        if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`);
        if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`);
        if (event.url) lines.push(`URL:${event.url}`);
        lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    return lines.map(foldLine).join("\r\n") + "\r\n";
}

function buildServer() {
    const server = new McpServer(
        { name: "ical-mcp", title: "iCalendar MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "ical_parse",
        {
            description:
                "Parse an iCalendar (.ics) document into VEVENT objects (unfolded lines, unescaped text, repeated properties as arrays).",
            inputSchema: z.object({ ical: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ ical }) => {
            try {
                const events = parseEvents(ical).slice(0, MAX_EVENTS);
                return json({ events, count: events.length });
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid iCalendar" });
            }
        },
    );

    server.registerTool(
        "ical_create",
        {
            description:
                "Build an iCalendar (.ics) document from events. ISO datetimes become UTC; YYYY-MM-DD becomes an all-day DATE.",
            inputSchema: z.object({
                events: z
                    .array(
                        z.object({
                            summary: z.string().min(1).max(1000),
                            start: z.string().min(1).max(64),
                            end: z.string().min(1).max(64).optional(),
                            description: z.string().max(4000).optional(),
                            location: z.string().max(1000).optional(),
                            url: z.string().max(2000).optional(),
                            uid: z.string().min(1).max(256).optional(),
                        }),
                    )
                    .min(1)
                    .max(MAX_EVENTS),
            }),
        },
        async ({ events }) => {
            try {
                return json({ ical: buildIcal(events) });
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid event" });
            }
        },
    );

    server.registerTool(
        "ical_upcoming",
        {
            description:
                "Return upcoming events from an iCalendar document (end or start at/after now; naive times treated as UTC), sorted by start.",
            inputSchema: z.object({
                ical: z.string().max(MAX_INPUT_CHARS),
                now: z.string().min(1).max(64).optional(),
                limit: z.number().int().min(1).max(200).optional(),
            }),
        },
        async ({ ical, now, limit }) => {
            try {
                const from = now ? new Date(now) : new Date();
                if (Number.isNaN(from.getTime())) throw new Error(`Invalid now: ${now}`);
                const upcoming = parseEvents(ical)
                    .map((event) => ({
                        ...event,
                        startDate: parseIcalDate(String(event.DTSTART ?? "")),
                        endDate: parseIcalDate(String(event.DTEND ?? event.DTSTART ?? "")),
                    }))
                    .filter(
                        (e) =>
                            (e.endDate && e.endDate >= from) ||
                            (e.startDate && e.startDate >= from),
                    )
                    .sort((a, b) => (a.startDate ?? 0) - (b.startDate ?? 0))
                    .slice(0, limit ?? 20)
                    .map(({ startDate: _s, endDate: _e, ...event }) => event);
                return json({ events: upcoming, count: upcoming.length });
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid iCalendar" });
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
                name: "ical-mcp",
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
