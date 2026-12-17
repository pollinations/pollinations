import { afterEach, describe, expect, it, vi } from "vitest";
import { kpiRoutes, parseWeeksBack } from "../worker/kpi.ts";

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("kpi worker bounds and fetch deadlines", () => {
    it("clamps negative and oversized weeks_back values to [0, 20]", () => {
        const q = (v?: string) => ({ req: { query: () => v } });
        expect(parseWeeksBack(q("-500"))).toBe(0);
        expect(parseWeeksBack(q("-1"))).toBe(0);
        expect(parseWeeksBack(q("0"))).toBe(0);
        expect(parseWeeksBack(q("999"))).toBe(20);
        expect(parseWeeksBack(q("not-a-number"), 8)).toBe(8);
    });

    it("passes AbortSignal timeout and clamped weeks_back to Tinybird", async () => {
        const seen: Array<{ url: string; signal?: AbortSignal | null }> = [];
        vi.stubGlobal("caches", {
            open: async () => ({
                match: async () => undefined,
                put: async () => undefined,
            }),
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                seen.push({ url: String(input), signal: init?.signal });
                return Response.json({ data: [] });
            }),
        );

        const res = await kpiRoutes.fetch(
            new Request(
                "https://kpi.pollinations.ai/retention?weeks_back=-500",
            ),
            {
                TINYBIRD_INGEST_URL: "https://api.tinybird.co",
                TINYBIRD_READ_TOKEN: "tb_tok",
            } as never,
        );
        expect(res.status).toBe(200);
        expect(new URL(seen[0].url).searchParams.get("weeks_back")).toBe("0");
        expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    });
});
