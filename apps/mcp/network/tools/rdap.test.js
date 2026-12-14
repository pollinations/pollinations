import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRdapCache, getRdapCacheStats, rdapTools } from "./rdap.js";

const domainWhois = rdapTools.find(([name]) => name === "domain_whois")[3];

describe("RDAP bounded projected cache", () => {
    afterEach(() => {
        clearRdapCache();
        vi.restoreAllMocks();
    });

    it("caches only projected summaries rather than multi-megabyte raw RDAP documents", async () => {
        const padding = "x".repeat(2 * 1024 * 1024); // 2 MiB raw notices bloat
        const fetchMock = vi.fn(
            async () =>
                new Response(
                    JSON.stringify({
                        ldhName: "example.com",
                        handle: "DOM-1",
                        status: ["active"],
                        notices: [{ description: [padding] }],
                        nameservers: [{ ldhName: "ns1.example.com" }],
                    }),
                    {
                        status: 200,
                        headers: { "content-type": "application/rdap+json" },
                    },
                ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const first = await domainWhois({ domain: "example.com" });
        const second = await domainWhois({ domain: "example.com" });

        expect(first).toEqual(second);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const stats = getRdapCacheStats();
        expect(stats.size).toBe(1);
        // Projected summary is ~150 bytes, nowhere near the 2 MiB raw payload
        expect(stats.bytes).toBeLessThan(1024);
    });

    it("skips caching projected entries exceeding 64 KiB and enforces total 2 MiB byte budget", async () => {
        const hugeNameservers = Array.from({ length: 3000 }, (_, i) => ({
            ldhName: `ns-${i}.very-long-subdomain-example-host.example.com`,
        }));
        const fetchMock = vi.fn(async (url) => {
            if (String(url).endsWith("/oversized.example")) {
                return new Response(
                    JSON.stringify({
                        ldhName: "oversized.example",
                        nameservers: hugeNameservers,
                    }),
                    { status: 200 },
                );
            }
            const domain = String(url).split("/").pop();
            const mediumNameservers = Array.from({ length: 800 }, (_, i) => ({
                ldhName: `ns-${i}.padded-host-label-0123456789.example.com`,
            }));
            return new Response(
                JSON.stringify({
                    ldhName: domain,
                    nameservers: mediumNameservers,
                }),
                { status: 200 },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        await domainWhois({ domain: "oversized.example" });
        expect(getRdapCacheStats().size).toBe(0);

        for (let i = 0; i < 80; i++) {
            await domainWhois({ domain: `d${i}.example` });
        }
        const stats = getRdapCacheStats();
        expect(stats.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
        expect(stats.size).toBeLessThan(80);
    });
});
