import { OrganizationIcon } from "@pollinations/ui/gen";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPPORTERS } from "./community";

afterEach(() => vi.unstubAllGlobals());

describe("community contributors", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
        vi.resetModules();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const month = (id: number, prs: number) => () =>
        Response.json({
            contributors: [
                {
                    id,
                    login: `user-${id}`,
                    avatar_url: "",
                    url: "",
                    prs,
                },
            ],
        });
    const status = (code: number) => () =>
        Response.json({ error: "upstream" }, { status: code });

    const stubMonths = (handlers: Record<string, () => Response>) => {
        const fetchMock = vi.fn(async (url: string) => {
            const monthId = url.match(/\/(\d{4}-\d{2})\.json$/)?.[1] ?? "";
            const handler = handlers[monthId];
            if (!handler) throw new Error(`Unexpected fetch: ${url}`);
            return handler();
        });
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
    };

    it("ignores errors in unused older fallback months", async () => {
        const fetchMock = stubMonths({
            "2026-11": month(11, 1),
            "2026-10": month(10, 2),
            "2026-09": month(9, 3),
            "2026-08": month(8, 4),
            "2026-07": month(7, 5),
            "2026-06": month(6, 6),
            "2026-05": status(500),
            "2026-04": status(503),
        });
        const { loadContributors } = await import("./community");

        const people = await loadContributors();

        expect(people.map((person) => person.id)).toEqual([6, 7, 8, 9, 10, 11]);
        expect(fetchMock).toHaveBeenCalledTimes(8);
    });

    it("reports an error when a needed month fails", async () => {
        stubMonths({
            "2026-11": month(11, 1),
            "2026-10": status(500),
            "2026-09": month(9, 3),
            "2026-08": month(8, 4),
            "2026-07": month(7, 5),
            "2026-06": month(6, 6),
            "2026-05": month(5, 7),
            "2026-04": month(4, 8),
        });
        const { loadContributors } = await import("./community");

        await expect(loadContributors()).rejects.toThrow("news 2026-10: 500");
    });

    it("reports an error when a fallback month is needed to fill six months", async () => {
        stubMonths({
            "2026-11": month(11, 1),
            "2026-10": month(10, 2),
            "2026-09": status(404),
            "2026-08": month(8, 4),
            "2026-07": month(7, 5),
            "2026-06": month(6, 6),
            "2026-05": status(500),
            "2026-04": month(4, 8),
        });
        const { loadContributors } = await import("./community");

        await expect(loadContributors()).rejects.toThrow("news 2026-05: 500");
    });

    it("uses an older fallback month when a recent month is not written yet", async () => {
        stubMonths({
            "2026-11": month(11, 1),
            "2026-10": month(10, 2),
            "2026-09": status(404),
            "2026-08": month(8, 4),
            "2026-07": month(7, 5),
            "2026-06": month(6, 6),
            "2026-05": month(5, 7),
            "2026-04": status(500),
        });
        const { loadContributors } = await import("./community");

        const people = await loadContributors();

        expect(people.map((person) => person.id)).toEqual([5, 6, 7, 8, 10, 11]);
    });
});

describe("community polls", () => {
    it("counts every answer reaction and requests polls ranked by total reactions", async () => {
        const { loadVotingIssues } = await import("./community");
        const fetchMock = vi.fn(async (_url: string) =>
            Response.json({
                items: [
                    {
                        number: 1,
                        title: "[Voting Issue] Which models should we add?",
                        html_url:
                            "https://github.com/pollinations/pollinations/issues/1",
                        reactions: {
                            "+1": 2,
                            heart: 3,
                            rocket: 4,
                            total_count: 9,
                        },
                    },
                ],
            }),
        );
        vi.stubGlobal("fetch", fetchMock);

        await expect(loadVotingIssues(3)).resolves.toEqual([
            {
                number: 1,
                title: "Which models should we add?",
                url: "https://github.com/pollinations/pollinations/issues/1",
                reactions: 9,
            },
        ]);
        const request = new URL(fetchMock.mock.calls[0][0]);
        expect(request.searchParams.get("sort")).toBe("reactions");
        expect(request.searchParams.get("order")).toBe("desc");
        expect(request.searchParams.get("per_page")).toBe("3");
    });
});

it("has a shared organization logo for every supporter", () => {
    const missing = SUPPORTERS.filter(
        ({ name }) =>
            !renderToStaticMarkup(createElement(OrganizationIcon, { name })),
    );
    expect(missing.map(({ name }) => name)).toEqual([]);
});
