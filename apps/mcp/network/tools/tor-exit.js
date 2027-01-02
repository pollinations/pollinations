import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";
import { parseAddress, validAddress } from "./cidr.js";

// Tor Project publishes this keyless bulk list of exit-node addresses.
const EXIT_LIST_URL = "https://check.torproject.org/torbulkexitlist";
const MAX_LIST_BYTES = 1024 * 1024;

async function checkExit(ip) {
    if (!validAddress(ip)) {
        throw new Error("Use a dotted-decimal IPv4 or zone-free IPv6 address");
    }
    const normalized = parseAddress(ip).toString();
    const response = await fetch(EXIT_LIST_URL, {
        headers: {
            Accept: "text/plain",
            "User-Agent": "Pollinations-Network/0.1 (hello@pollinations.ai)",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(10000),
    });
    try {
        if (!response.ok) {
            throw new Error(
                `Tor exit list returned HTTP ${response.status}${response.headers.has("retry-after") ? `; retry after ${response.headers.get("retry-after")}` : ""}`,
            );
        }
        const text = await readResponseText(
            response,
            MAX_LIST_BYTES,
            () => new Error("Tor exit list response exceeds 1 MiB"),
        );
        const exits = new Set();
        for (const line of text.split(/\r?\n/)) {
            const value = line.trim();
            if (!value || !validAddress(value)) continue;
            exits.add(parseAddress(value).toString());
        }
        if (exits.size === 0) {
            throw new Error("Tor exit list returned no valid addresses");
        }
        return {
            ip: normalized,
            is_exit_node: exits.has(normalized),
            exit_nodes_checked: exits.size,
            source_url: EXIT_LIST_URL,
        };
    } finally {
        await response.body?.cancel();
    }
}

export const torExitTools = [
    [
        "tor_exit_check",
        "Check whether an IPv4 or IPv6 address appears on the Tor Project's public bulk exit-node list. Downloads the current list (about 1,300 exits) once per call; no key needed. A positive result means the address was listed as an exit in the latest published list, not that traffic currently originates from it.",
        {
            ip: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .describe("IPv4 or zone-free IPv6 address to check"),
        },
        ({ ip }) => checkExit(ip),
    ],
];
