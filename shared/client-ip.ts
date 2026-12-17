import type { Context } from "hono";

/** The visitor IP that Cloudflare saw. Clients cannot set CF-Connecting-IP. */
export function getRealClientIp(c: Context): string {
    return c.req.header("cf-connecting-ip") || "unknown";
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

/** Expand IPv6 `::` shorthand to full lowercase 8-group form. */
function expandIPv6(ip: string): string {
    const lower = ip.toLowerCase();
    if (!lower.includes("::")) {
        return lower
            .split(":")
            .map((group) => group.padStart(4, "0"))
            .join(":");
    }
    const halves = lower.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const middle = Array(Math.max(0, 8 - left.length - right.length)).fill(
        "0000",
    );
    return [...left, ...middle, ...right]
        .map((group) => group.padStart(4, "0"))
        .join(":");
}

/** The address to count a visitor by; an IPv6 visitor usually holds a /64. */
export function rateLimitAddress(ip: string): string {
    const normalized = stripIPv4MappedPrefix(ip);
    return normalized.includes(":")
        ? expandIPv6(normalized).split(":").slice(0, 4).join(":")
        : normalized;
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
