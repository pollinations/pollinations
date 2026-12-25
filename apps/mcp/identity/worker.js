import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const AMBIGUOUS = /[Il1O0|]/g;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

// Unbiased index in [0, max) via rejection sampling.
function randomIndex(max) {
    const limit = Math.floor(256 / max) * max;
    let value;
    do {
        value = randomBytes(1)[0];
    } while (value >= limit);
    return value % max;
}

function uuidV4() {
    const bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let lastUlidTime = -1;
let lastUlidRandom = new Uint8Array(10);

function ulid() {
    const now = Date.now();
    if (now > lastUlidTime) {
        lastUlidTime = now;
        lastUlidRandom = randomBytes(10);
    } else {
        // Same millisecond (or clock skew): increment the random component.
        let carry = 1;
        for (let i = lastUlidRandom.length - 1; i >= 0 && carry; i--) {
            const sum = lastUlidRandom[i] + carry;
            lastUlidRandom[i] = sum & 0xff;
            carry = sum > 0xff ? 1 : 0;
        }
        if (carry) {
            lastUlidTime += 1;
            lastUlidRandom = randomBytes(10);
        }
    }
    let time = lastUlidTime;
    const timePart = new Array(10);
    for (let i = 9; i >= 0; i--) {
        timePart[i] = CROCKFORD[time % 32];
        time = Math.floor(time / 32);
    }
    let value = BigInt(
        `0x${[...lastUlidRandom].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
    );
    const randomPart = new Array(16);
    for (let i = 15; i >= 0; i--) {
        randomPart[i] = CROCKFORD[Number(value % 32n)];
        value /= 32n;
    }
    return timePart.join("") + randomPart.join("");
}

function generatePassword({ length, lower, upper, digits, symbols, excludeAmbiguous }) {
    let alphabet = "";
    const classes = [];
    if (lower) classes.push("abcdefghijklmnopqrstuvwxyz");
    if (upper) classes.push("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    if (digits) classes.push("0123456789");
    if (symbols) classes.push("!@#$%^&*()-_=+[]{}<>?");
    if (!classes.length) throw new Error("Enable at least one character class");
    for (const cls of classes) {
        alphabet += excludeAmbiguous ? cls.replace(AMBIGUOUS, "") : cls;
    }
    const chars = classes.map((cls) => {
        const pool = excludeAmbiguous ? cls.replace(AMBIGUOUS, "") : cls;
        return pool[randomIndex(pool.length)];
    });
    while (chars.length < length) {
        chars.push(alphabet[randomIndex(alphabet.length)]);
    }
    // Fisher–Yates shuffle so required classes are not always in front.
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomIndex(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join("");
}

function base64UrlDecode(segment) {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const binary = atob(padded);
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJwt(token) {
    const parts = token.trim().split(".");
    if (parts.length !== 3) throw new Error("A JWT has exactly three dot-separated parts");
    const [headerB64, payloadB64, signature] = parts;
    const decodeJson = (segment, label) => {
        try {
            return JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
        } catch {
            throw new Error(`JWT ${label} is not base64url-encoded JSON`);
        }
    };
    const header = decodeJson(headerB64, "header");
    const payload = decodeJson(payloadB64, "payload");
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiry = {};
    if (typeof payload?.exp === "number") {
        expiry.expiresAt = new Date(payload.exp * 1000).toISOString();
        expiry.expired = payload.exp < nowSeconds;
        expiry.secondsUntilExpiry = payload.exp - nowSeconds;
    }
    if (typeof payload?.iat === "number") {
        expiry.issuedAt = new Date(payload.iat * 1000).toISOString();
    }
    return { header, payload, signature, signaturePresent: signature.length > 0, ...expiry };
}

function buildServer() {
    const server = new McpServer(
        { name: "identity-mcp", title: "Identity & Tokens MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "uuid_generate",
        {
            description:
                "Generate one or more random UUID v4 values using a CSPRNG.",
            inputSchema: z.object({
                count: z.number().int().min(1).max(100).optional(),
            }),
        },
        async ({ count }) =>
            json({ uuids: Array.from({ length: count ?? 1 }, uuidV4) }),
    );

    server.registerTool(
        "ulid_generate",
        {
            description:
                "Generate one or more ULIDs (time-ordered, Crockford base32). Values generated in the same millisecond are strictly increasing.",
            inputSchema: z.object({
                count: z.number().int().min(1).max(100).optional(),
            }),
        },
        async ({ count }) =>
            json({ ulids: Array.from({ length: count ?? 1 }, ulid) }),
    );

    server.registerTool(
        "password_generate",
        {
            description:
                "Generate a cryptographically secure password (or several) with selectable character classes. One character from each enabled class is guaranteed.",
            inputSchema: z.object({
                length: z.number().int().min(4).max(256).optional(),
                lower: z.boolean().optional(),
                upper: z.boolean().optional(),
                digits: z.boolean().optional(),
                symbols: z.boolean().optional(),
                excludeAmbiguous: z.boolean().optional(),
                count: z.number().int().min(1).max(20).optional(),
            }),
        },
        async ({ length = 20, lower = true, upper = true, digits = true, symbols = false, excludeAmbiguous = false, count = 1 }) => {
            try {
                const options = { length, lower, upper, digits, symbols, excludeAmbiguous };
                return json({
                    passwords: Array.from({ length: count }, () =>
                        generatePassword(options),
                    ),
                });
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid options" });
            }
        },
    );

    server.registerTool(
        "jwt_decode",
        {
            description:
                "Decode a JWT's header and claims (including exp/iat readability). The signature is NOT verified — this only inspects token contents.",
            inputSchema: z.object({ token: z.string().min(1).max(16384) }),
        },
        async ({ token }) => {
            try {
                return json(decodeJwt(token));
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid token" });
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
                name: "identity-mcp",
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
