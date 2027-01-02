import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

// Tor Project Onionoo summary API, keyless. The summary document lists
// relays with nickname, fingerprint, addresses and running flag; it has no
// bandwidth field (that lives on the details endpoint, which also returns
// operator contact addresses, so this tool does not call it).
async function lookup({ search, limit = 5 }) {
    const url = new URL("https://onionoo.torproject.org/summary");
    if (search) url.searchParams.set("search", search);
    url.searchParams.set("limit", String(limit));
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
                `Onionoo returned HTTP ${response.status}${response.headers.has("retry-after") ? `; retry after ${response.headers.get("retry-after")}` : ""}`,
            );
        const data = JSON.parse(
            await readResponseText(
                response,
                1024 * 1024,
                () => new Error("Onionoo response exceeds 1 MiB"),
            ),
        );
        if (!data || !Array.isArray(data.relays))
            throw new Error("Onionoo returned an unexpected response");
        return {
            search: search ?? null,
            limit,
            total: data.relays.length + (data.relays_truncated ?? 0),
            published: data.relays_published ?? null,
            relays: data.relays.map((relay) => ({
                nickname: relay.n ?? null,
                fingerprint: relay.f ?? null,
                addresses: relay.a ?? [],
                running: relay.r ?? null,
            })),
        };
    } finally {
        await response.body?.cancel();
    }
}

export const torTools = [
    [
        "tor_relays",
        "Search the Tor relay directory through the Tor Project's public Onionoo API. Returns matching relays with nickname, fingerprint, addresses and running flag; no key needed, one fetch per call. Nicknames repeat across a relay family, so the fingerprint is the relay's identity, never the nickname alone. Without a search term it returns the most recently seen relays and total is the whole catalog size (about ten thousand).",
        {
            search: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .optional()
                .describe(
                    "Nickname, fingerprint or address to match; omit to list relays",
                ),
            limit: z.number().int().min(1).max(10).default(5),
        },
        ({ search, limit }) => lookup({ search, limit }),
    ],
];
