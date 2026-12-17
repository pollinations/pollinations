import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";
import { validAddress } from "./cidr.js";
import { publicUrl } from "./http.js";

// Adapted from hellway803-creator's RDAP Whois server.
// RDAP.org redirects to the authoritative registry; no caller key is forwarded.
const cache = new Map();
const MAX_CACHE = 200;
const TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
async function lookup(kind, target) {
    // Callers validate the target first. Encoding it would turn IPv6
    // colons into %3A, which rdap.org answers with 400.
    const url = `https://rdap.org/${kind}/${target}`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const signal = AbortSignal.timeout(10000);
    let current = url;
    let redirects = 0;
    for (;;) {
        const response = await fetch(current, {
            headers: {
                Accept: "application/rdap+json, application/json",
                "User-Agent":
                    "Pollinations-Network/0.1 (hello@pollinations.ai)",
            },
            redirect: "manual",
            signal,
        });
        const location = response.headers.get("location");
        if (REDIRECT_STATUSES.has(response.status) && location) {
            await response.body?.cancel();
            if (redirects >= MAX_REDIRECTS)
                throw new Error("RDAP stopped after five redirects");
            const next = publicUrl(new URL(location, current).href);
            if (next.protocol !== "https:")
                throw new Error("RDAP redirects must use HTTPS");
            current = next.href;
            redirects++;
            continue;
        }
        try {
            if (!response.ok)
                throw new Error(
                    `RDAP returned HTTP ${response.status}${response.status === 404 ? ": no registration data" : ""}${response.headers.has("retry-after") ? `; retry after ${response.headers.get("retry-after")}` : ""}`,
                );
            const value = JSON.parse(
                await readResponseText(
                    response,
                    8 * 1024 * 1024,
                    () => new Error("RDAP response exceeds 8 MiB"),
                ),
            );
            if (cache.size >= MAX_CACHE)
                cache.delete(cache.keys().next().value);
            cache.set(url, { at: Date.now(), value });
            return value;
        } finally {
            await response.body?.cancel();
        }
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
            const d = await lookup("autnum", number);
            return {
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
            };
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
            const d = await lookup("domain", target);
            return {
                domain: d.ldhName?.toLowerCase() ?? target,
                handle: d.handle ?? null,
                status: d.status ?? [],
                events: events(d),
                nameservers: (d.nameservers ?? [])
                    .map((n) => n.ldhName?.toLowerCase())
                    .filter(Boolean),
                registrar: entityName(d, "registrar"),
            };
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
            const d = await lookup("ip", ip);
            return {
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
            };
        },
    ],
];
