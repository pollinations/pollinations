import { afterEach, expect, test, vi } from "vitest";
import { loadContributors } from "./community";

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

test("shows the latest six contributor months when an unused spare month fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T00:00:00Z"));
    const contributor = {
        id: 1,
        login: "contributor",
        avatar_url: "https://example.com/avatar.png",
        url: "https://github.com/contributor",
        prs: 1,
    };
    const mock = vi.fn(async (url: string) => {
        if (url.endsWith("/2026-05.json"))
            return new Response(null, { status: 503 });
        return Response.json({ contributors: [contributor] });
    });
    vi.stubGlobal("fetch", mock);

    await expect(loadContributors()).resolves.toEqual([
        { ...contributor, prs: 6 },
    ]);
    expect(mock).toHaveBeenCalledTimes(8);
});

test("still reports errors from months needed to calculate the ranking", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-12-13T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: string) =>
        url.endsWith("/2027-06.json")
            ? new Response(null, { status: 503 })
            : Response.json({ contributors: [] }),
    );

    await expect(loadContributors()).rejects.toThrow("news 2027-06: 503");
});
