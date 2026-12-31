import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

// PeeringDB publishes public network/peering profiles without an API key.
// Cache successful lookups because the data changes slowly and the public API
// is shared infrastructure.
const API_ROOT = "https://www.peeringdb.com/api/net";
const cache = new Map();
const MAX_CACHE = 200;
const TTL_MS = 10 * 60 * 1000;
const NOTES_LIMIT = 1_000;

function cleanText(value) {
    if (typeof value !== "string") return "";
    return value.replace(/\s+/g, " ").trim();
}

function limitText(value, limit) {
    const text = cleanText(value);
    const characters = [...text];
    return {
        text:
            characters.length > limit
                ? characters.slice(0, limit).join("")
                : text,
        truncated: characters.length > limit,
    };
}

function normalizeAsn(value) {
    return Number(String(value).replace(/^AS/i, ""));
}

async function lookup(asn) {
    const url = `${API_ROOT}?asn=${asn}`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const response = await fetch(url, {
        headers: {
            Accept: "application/json",
            "User-Agent": "Pollinations-Network/0.1 (hello@pollinations.ai)",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(10000),
    });
    try {
        if (!response.ok)
            throw new Error(
                `PeeringDB returned HTTP ${response.status}${response.headers.has("retry-after") ? `; retry after ${response.headers.get("retry-after")}` : ""}`,
            );
        const value = JSON.parse(
            await readResponseText(
                response,
                1024 * 1024,
                () => new Error("PeeringDB response exceeds 1 MiB"),
            ),
        );
        if (!value || !Array.isArray(value.data))
            throw new Error("PeeringDB returned an unexpected response");
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set(url, { at: Date.now(), value });
        return value;
    } finally {
        await response.body?.cancel();
    }
}

function formatNetwork(item) {
    const network = item && typeof item === "object" ? item : {};
    const notes = limitText(network.notes, NOTES_LIMIT);
    return {
        id: network.id ?? null,
        asn: network.asn ?? null,
        name: cleanText(network.name) || null,
        website: cleanText(network.website) || null,
        info_type: cleanText(network.info_type) || null,
        info_types: Array.isArray(network.info_types)
            ? network.info_types.map(cleanText).filter(Boolean)
            : [],
        traffic: cleanText(network.info_traffic) || null,
        ratio: cleanText(network.info_ratio) || null,
        scope: cleanText(network.info_scope) || null,
        ipv6: network.info_ipv6 ?? null,
        ix_count: network.ix_count ?? null,
        fac_count: network.fac_count ?? null,
        notes: notes.text || null,
        notes_truncated: notes.truncated,
        url:
            typeof network.asn === "number"
                ? `https://www.peeringdb.com/asn/${network.asn}`
                : null,
    };
}

export const peeringDbTools = [
    [
        "peeringdb_network",
        "Look up a network's public PeeringDB profile by Autonomous System number. Returns organization name, website, traffic/ratio/scope, IPv4/IPv6 flags, IX and facility counts, notes and the PeeringDB profile link. No API key is needed; successful lookups are cached for ten minutes.",
        {
            asn: z
                .union([
                    z.number().int().min(1).max(4294967295),
                    z
                        .string()
                        .trim()
                        .regex(/^(?:AS)?[1-9]\d{0,9}$/i)
                        .refine(
                            (value) =>
                                Number(value.replace(/^AS/i, "")) <= 4294967295,
                            "ASN must be at most 4294967295",
                        ),
                ])
                .describe("AS number, e.g. 13335 or AS13335"),
        },
        async ({ asn }) => {
            const number = normalizeAsn(asn);
            const data = await lookup(number);
            return {
                asn: number,
                networks: data.data.map(formatNetwork),
            };
        },
    ],
];
