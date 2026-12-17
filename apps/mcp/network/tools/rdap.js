import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";
import { validAddress } from "./cidr.js";

// Adapted from hellway803-creator's RDAP Whois server.
// RDAP.org redirects to the authoritative registry; no caller key is forwarded.
const cache = new Map();
const MAX_CACHE = 200;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024;
const TTL_MS = 10 * 60 * 1000;
let cacheBytes = 0;

function deleteCacheEntry(key) {
    const existing = cache.get(key);
    if (!existing) return;
    cache.delete(key);
    cacheBytes -= existing.bytes;
}

function storeCacheEntry(key, value) {
    deleteCacheEntry(key);
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > MAX_ENTRY_BYTES) return;
    while (
        cache.size > 0 &&
        (cache.size >= MAX_CACHE || cacheBytes + bytes > MAX_CACHE_BYTES)
    ) {
        deleteCacheEntry(cache.keys().next().value);
    }
    cache.set(key, { at: Date.now(), value, bytes });
    cacheBytes += bytes;
}

export function getRdapCacheStats() {
    return { size: cache.size, bytes: cacheBytes };
}

export function clearRdapCache() {
    cache.clear();
    cacheBytes = 0;
}

async function lookup(kind, target, project) {
    // Callers validate the target first. Encoding it would turn IPv6
    // colons into %3A, which rdap.org answers with 400.
    const url = `https://rdap.org/${kind}/${target}`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    if (hit) deleteCacheEntry(url);
    const response = await fetch(url, {
        headers: {
            Accept: "application/rdap+json, application/json",
            "User-Agent": "Pollinations-Network/0.1 (hello@pollinations.ai)",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(10000),
    });
    try {
        if (!response.ok)
            throw new Error(
                `RDAP returned HTTP ${response.status}${response.status === 404 ? ": no registration data" : ""}${response.headers.has("retry-after") ? `; retry after ${response.headers.get("retry-after")}` : ""}`,
            );
        const raw = JSON.parse(
            await readResponseText(
                response,
                8 * 1024 * 1024,
                () => new Error("RDAP response exceeds 8 MiB"),
            ),
        );
        const projected = project(raw);
        storeCacheEntry(url, projected);
        return projected;
    } finally {
        await response.body?.cancel();
    }
}
function events(data) {
    return Object.fromEntries(
        (data.events ?? []).map((e) => [e.eventAction, e.eventDate]),
    );
}
function entityName(data, role) {
    const named = (data.entities ?? [])
        .filter((e) => (e.roles ?? []).includes(role))
        .map((e) => {
            const vcard = e.vcardArray?.[1] ?? [];
            return {
                name: vcard
                    .filter((v) => v[0] === "fn")
                    .map((v) => v[3])
                    .join(" "),
                kind: vcard.find((v) => v[0] === "kind")?.[3],
            };
        })
        .filter((e) => e.name);
    // Registries such as RIPE can list a maintainer handle as an individual
    // registrant before the organization entry; prefer the vCard org.
    return (
        (
            named.find((e) => String(e.kind ?? "").toLowerCase() === "org") ??
            named[0]
        )?.name ?? null
    );
}
export const rdapTools = [
    [
        "asn_whois",
        "Read authoritative public RDAP registration data for an Autonomous System number. Accepts asplain or AS-prefixed input and returns its registered range, organization, country, status and dates.",
        {
            asn: z.union([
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
            ]),
        },
        async ({ asn }) => {
            const number = Number(String(asn).replace(/^AS/i, ""));
            return lookup("autnum", number, (d) => ({
                asn: number,
                handle: d.handle ?? null,
                name: d.name ?? null,
                organization: entityName(d, "registrant"),
                country: d.country ?? null,
                type: d.type ?? null,
                startAutnum: d.startAutnum ?? null,
                endAutnum: d.endAutnum ?? null,
                events: events(d),
                status: d.status ?? [],
            }));
        },
    ],
    [
        "domain_whois",
        "Read authoritative public RDAP domain registration dates, registrar, nameservers and status. Results may be cached for ten minutes; registries can rate-limit requests.",
        { domain: z.string().trim().min(1).max(253) },
        async ({ domain }) => {
            const target = domain.toLowerCase().replace(/\.$/, "");
            if (
                !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(
                    target,
                )
            )
                throw new Error(
                    "Use a plain ASCII/punycode domain name without a scheme, credentials or path.",
                );
            return lookup("domain", target, (d) => ({
                domain: d.ldhName?.toLowerCase() ?? target,
                handle: d.handle ?? null,
                status: d.status ?? [],
                events: events(d),
                nameservers: (d.nameservers ?? [])
                    .map((n) => n.ldhName?.toLowerCase())
                    .filter(Boolean),
                registrar: entityName(d, "registrar"),
            }));
        },
    ],
    [
        "ip_whois",
        "Read authoritative public RDAP network allocation, organization, range and registration dates for an IPv4 or zone-free IPv6 address. Country is null when the registry does not provide it.",
        { ip: z.string().trim().min(1).max(100) },
        async ({ ip }) => {
            if (!validAddress(ip))
                throw new Error(
                    "Use dotted-decimal IPv4 or zone-free IPv6 without leading-zero IPv4 components.",
                );
            return lookup("ip", ip, (d) => ({
                handle: d.handle ?? null,
                name: d.name ?? null,
                organization: entityName(d, "registrant"),
                country: d.country ?? null,
                type: d.type ?? null,
                ipVersion: d.ipVersion ?? null,
                startAddress: d.startAddress ?? null,
                endAddress: d.endAddress ?? null,
                events: events(d),
                status: d.status ?? [],
            }));
        },
    ],
];
