import ipaddr from "ipaddr.js";
import { z } from "zod";
import { parseAddress, validAddress } from "./cidr.js";

const MAX_SPLIT_BITS = 8;
const MAX_SPLIT_SUBNETS = 1 << MAX_SPLIT_BITS;
const MAX_SUMMARIZE_CIDRS = 100;

function ipToBigInt(parsedIp) {
    let value = 0n;
    for (const byte of parsedIp.toByteArray()) {
        value = (value << 8n) | BigInt(byte);
    }
    return value;
}

function bigIntToIp(value, version) {
    const byteCount = version === 4 ? 4 : 16;
    const bytes = new Array(byteCount);
    let remaining = value;
    for (let i = byteCount - 1; i >= 0; i--) {
        bytes[i] = Number(remaining & 0xffn);
        remaining >>= 8n;
    }
    return ipaddr.fromByteArray(bytes).toString();
}

function parseCidr(text) {
    if (typeof text !== "string" || text.trim().length === 0) {
        throw new Error(
            "Use dotted-decimal IPv4 or zone-free IPv6 with a CIDR prefix",
        );
    }
    const trimmed = text.trim();
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
        throw new Error(
            `Invalid CIDR "${text}": use dotted-decimal IPv4 or zone-free IPv6 with a CIDR prefix`,
        );
    }
    const [addrText, prefixText] = parts;
    if (!validAddress(addrText) || !/^(0|[1-9]\d{0,2})$/.test(prefixText)) {
        throw new Error(
            `Invalid CIDR "${text}": use dotted-decimal IPv4 or zone-free IPv6 with a CIDR prefix`,
        );
    }
    const ip = parseAddress(addrText);
    const version = ip.kind() === "ipv4" ? 4 : 6;
    const bits = version === 4 ? 32 : 128;
    const prefix = Number(prefixText);
    if (prefix < 0 || prefix > bits) {
        throw new Error(
            `Invalid prefix length /${prefix} for IPv${version} (must be 0..${bits})`,
        );
    }
    const hostBits = BigInt(bits - prefix);
    const size = 1n << hostBits;
    const raw = ipToBigInt(ip);
    const start = (raw >> hostBits) << hostBits;
    const end = start + size - 1n;
    return {
        version,
        family: version === 4 ? "ipv4" : "ipv6",
        bits,
        prefix,
        start,
        end,
        canonical: `${bigIntToIp(start, version)}/${prefix}`,
    };
}

function parseTargetIpOrCidr(text) {
    if (typeof text !== "string" || text.trim().length === 0) {
        throw new Error(
            "Target must be a valid dotted-decimal IPv4 or zone-free IPv6 address or CIDR",
        );
    }
    const trimmed = text.trim();
    if (trimmed.includes("/")) return parseCidr(trimmed);
    if (!validAddress(trimmed)) {
        throw new Error(
            `Invalid IP address "${text}": use dotted-decimal IPv4 or zone-free IPv6`,
        );
    }
    const ip = parseAddress(trimmed);
    const version = ip.kind() === "ipv4" ? 4 : 6;
    const bits = version === 4 ? 32 : 128;
    const value = ipToBigInt(ip);
    return {
        version,
        family: version === 4 ? "ipv4" : "ipv6",
        bits,
        prefix: bits,
        start: value,
        end: value,
        canonical: bigIntToIp(value, version),
    };
}

function assertSameFamily(a, b) {
    if (a.version !== b.version) {
        throw new Error("Mixed IPv4 and IPv6 addresses are not supported");
    }
}

function summarizeCidrs(cidrs) {
    if (!Array.isArray(cidrs) || cidrs.length === 0) {
        throw new Error(
            "Parameter 'cidrs' is required and must contain 1 to 100 CIDRs",
        );
    }
    if (cidrs.length > MAX_SUMMARIZE_CIDRS) {
        throw new Error(
            `Parameter 'cidrs' accepts at most ${MAX_SUMMARIZE_CIDRS} entries`,
        );
    }
    const parsed = cidrs.map(parseCidr);
    const { version, family, bits } = parsed[0];
    for (const item of parsed) {
        assertSameFamily(parsed[0], item);
    }
    parsed.sort((a, b) =>
        a.start < b.start
            ? -1
            : a.start > b.start
              ? 1
              : a.end < b.end
                ? -1
                : a.end > b.end
                  ? 1
                  : 0,
    );
    const merged = [];
    for (const { start, end } of parsed) {
        const prev = merged.at(-1);
        if (prev && start <= prev.end + 1n) {
            if (end > prev.end) prev.end = end;
        } else {
            merged.push({ start, end });
        }
    }
    const output = [];
    for (const interval of merged) {
        let cursor = interval.start;
        while (cursor <= interval.end) {
            let maxHostBits = 0;
            while (maxHostBits < bits) {
                const nextSize = 1n << BigInt(maxHostBits + 1);
                if ((cursor & (nextSize - 1n)) !== 0n) break;
                if (cursor + nextSize - 1n > interval.end) break;
                maxHostBits++;
            }
            const prefix = bits - maxHostBits;
            output.push(`${bigIntToIp(cursor, version)}/${prefix}`);
            cursor += 1n << BigInt(maxHostBits);
        }
    }
    return {
        operation: "summarize",
        family,
        inputCount: cidrs.length,
        outputCount: output.length,
        cidrs: output,
    };
}

export function subnetOps({ operation, cidr, target, new_prefix, cidrs }) {
    switch (operation) {
        case "contains": {
            if (!cidr) {
                throw new Error(
                    "Parameter 'cidr' is required for 'contains' operation",
                );
            }
            if (!target) {
                throw new Error(
                    "Parameter 'target' is required for 'contains' operation",
                );
            }
            const base = parseCidr(cidr);
            const candidate = parseTargetIpOrCidr(target);
            assertSameFamily(base, candidate);
            return {
                operation: "contains",
                cidr: base.canonical,
                target: candidate.canonical,
                contained:
                    candidate.start >= base.start && candidate.end <= base.end,
            };
        }
        case "overlaps": {
            if (!cidr) {
                throw new Error(
                    "Parameter 'cidr' is required for 'overlaps' operation",
                );
            }
            if (!target) {
                throw new Error(
                    "Parameter 'target' is required for 'overlaps' operation",
                );
            }
            const base = parseCidr(cidr);
            const other = parseCidr(target);
            assertSameFamily(base, other);
            return {
                operation: "overlaps",
                cidr: base.canonical,
                target: other.canonical,
                overlaps: base.start <= other.end && other.start <= base.end,
            };
        }
        case "split": {
            if (!cidr) {
                throw new Error(
                    "Parameter 'cidr' is required for 'split' operation",
                );
            }
            if (
                typeof new_prefix !== "number" ||
                !Number.isInteger(new_prefix)
            ) {
                throw new Error(
                    "Integer parameter 'new_prefix' is required for 'split' operation",
                );
            }
            const base = parseCidr(cidr);
            if (new_prefix < base.prefix || new_prefix > base.bits) {
                throw new Error(
                    `Invalid new_prefix /${new_prefix}: must be between ${base.prefix} and ${base.bits} for ${base.canonical}`,
                );
            }
            const diff = new_prefix - base.prefix;
            if (diff > MAX_SPLIT_BITS) {
                throw new Error(
                    `Split would produce ${1n << BigInt(diff)} subnets, exceeding the maximum of ${MAX_SPLIT_SUBNETS} (new_prefix - prefix must be <= ${MAX_SPLIT_BITS})`,
                );
            }
            const count = 1 << diff;
            const step = 1n << BigInt(base.bits - new_prefix);
            const subnets = [];
            for (let i = 0; i < count; i++) {
                const addr = base.start + step * BigInt(i);
                subnets.push(`${bigIntToIp(addr, base.version)}/${new_prefix}`);
            }
            return {
                operation: "split",
                cidr: base.canonical,
                newPrefix: new_prefix,
                count,
                subnets,
            };
        }
        case "summarize":
            return summarizeCidrs(cidrs);
        default:
            throw new Error(
                `Unsupported operation "${operation}": use contains, overlaps, split, or summarize`,
            );
    }
}

export const subnetTools = [
    [
        "subnet_ops",
        "Perform local IPv4/IPv6 CIDR subnet operations: 'contains' (check if an IP or CIDR is inside a CIDR), 'overlaps' (check if two CIDRs share addresses), 'split' (divide a CIDR into up to 256 equal subnets at new_prefix), or 'summarize' (merge 1..100 same-family CIDRs into minimal sorted non-overlapping canonical CIDRs). Runs locally with zero network calls.",
        {
            operation: z
                .enum(["contains", "overlaps", "split", "summarize"])
                .describe(
                    "Operation to perform: contains, overlaps, split, or summarize",
                ),
            cidr: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "Base IPv4/IPv6 CIDR (required for contains, overlaps, split)",
                ),
            target: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "Target IP or CIDR for contains, or target CIDR for overlaps",
                ),
            new_prefix: z
                .number()
                .int()
                .min(0)
                .max(128)
                .optional()
                .describe(
                    "Target prefix length for split (max 256 resulting subnets)",
                ),
            cidrs: z
                .array(z.string().trim().min(1).max(100))
                .min(1)
                .max(100)
                .optional()
                .describe("List of 1..100 same-family CIDRs to summarize"),
        },
        (args) => subnetOps(args),
    ],
];
