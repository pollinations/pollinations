import type { Context } from "hono";

/** The visitor IP that Cloudflare saw. Clients cannot set CF-Connecting-IP. */
export function getRealClientIp(c: Context): string {
    return c.req.header("cf-connecting-ip") || "unknown";
}

// Every Worker's fetch to another zone arrives from this one address
// (developers.cloudflare.com/fundamentals/reference/http-headers). Cloudflare
// sets CF-Worker to the calling Worker's domain and Workers cannot change it,
// so each Worker owner gets its own bucket instead of sharing one.
const WORKERS_EGRESS_IP = "2a06:98c0:3600::103";

/** The client to count a request under: its IPv4 address or IPv6 /64, or the calling Worker's domain on Cloudflare's shared Workers IP. */
export function clientBucket(headers: Headers): string | null {
    const ip = headers.get("cf-connecting-ip");
    const worker = headers.get("cf-worker");
    if (ip === WORKERS_EGRESS_IP && worker) return `worker:${worker}`;
    return ip && rateLimitAddress(stripIPv4MappedPrefix(ip));
}

/** Lowercase, zero-padded hex encoding of a byte buffer. */
export function bytesToHex(bytes: ArrayBuffer): string {
    return Array.from(new Uint8Array(bytes))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

/** Salted SHA-256 hash of the full IP — irreversible without the salt. */
export async function hashIp(
    ip: string | undefined,
    salt: string,
): Promise<string | undefined> {
    if (!ip) return undefined;
    const data = new TextEncoder().encode(`${salt}:${ip}`);
    return bytesToHex(await crypto.subtle.digest("SHA-256", data));
}

/** Strip `::ffff:` prefix from IPv4-mapped IPv6 addresses. */
export function stripIPv4MappedPrefix(ip: string): string {
    const match = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    return match ? match[1] : ip;
}

/** Expand IPv6 `::` shorthand to full 8-group form. */
function expandIPv6(ip: string): string {
    if (!ip.includes("::")) {
        return ip
            .split(":")
            .map((group) => group.padStart(4, "0"))
            .join(":");
    }
    const halves = ip.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const middle = Array(8 - left.length - right.length).fill("0000");
    return [...left, ...middle, ...right]
        .map((group) => group.padStart(4, "0"))
        .join(":");
}

/** The address to count a visitor by; an IPv6 visitor usually holds a /64. */
export function rateLimitAddress(ip: string): string {
    return ip.includes(":")
        ? expandIPv6(ip).split(":").slice(0, 4).join(":")
        : ip;
}

/** Truncate IP to /24 subnet (IPv4) or /48 subnet (IPv6, first 3 groups). */
export function truncateIpToSubnet(ip: string | undefined): string | undefined {
    if (!ip) return undefined;
    const normalized = stripIPv4MappedPrefix(ip);
    if (normalized.includes(".")) {
        const parts = normalized.split(".");
        if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
    }
    if (normalized.includes(":")) {
        const groups = expandIPv6(normalized).split(":");
        return `${groups[0]}:${groups[1]}:${groups[2]}::`;
    }
    return undefined;
}
