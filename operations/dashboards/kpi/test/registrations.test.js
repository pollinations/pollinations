import { afterEach, expect, it, vi } from "vitest";
import { kpiRoutes } from "../worker/kpi.ts";

afterEach(() => vi.unstubAllGlobals());

it("adds all-time account totals and starts at the week of Oct 1, 2025", async () => {
    vi.stubGlobal("caches", {
        open: async () => ({
            match: async () => undefined,
            put: async () => {},
        }),
    });
    const fetch = vi.fn(async () =>
        Response.json({
            data: [
                {
                    week_start: "2024-03-04",
                    registrations: 100,
                    banned: 10,
                    held: 0,
                },
                {
                    week_start: "2025-09-22",
                    registrations: 50,
                    banned: 0,
                    held: 4,
                },
                {
                    week_start: "2025-09-29",
                    registrations: 20,
                    banned: 5,
                    held: 2,
                },
                {
                    week_start: "2025-10-06",
                    registrations: 30,
                    banned: 1,
                    held: 9,
                },
            ],
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const res = await kpiRoutes.request("/registrations", undefined, {
        TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
        TINYBIRD_READ_TOKEN: "test-only-token",
    });
    // No min_created_at: the totals need every week.
    expect(fetch.mock.calls[0][0]).toBe(
        "https://tinybird.test/v0/pipes/kpi_registrations.json?",
    );
    expect((await res.json()).data).toEqual([
        {
            week_start: "2025-09-29",
            registrations: 20,
            banned: 5,
            held: 2,
            total_accounts: 170,
            unbanned_accounts: 155,
            unheld_accounts: 164,
        },
        {
            week_start: "2025-10-06",
            registrations: 30,
            banned: 1,
            held: 9,
            total_accounts: 200,
            unbanned_accounts: 184,
            unheld_accounts: 185,
        },
    ]);
});
