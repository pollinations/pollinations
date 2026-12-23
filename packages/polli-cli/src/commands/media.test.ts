import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { confirm } from "../lib/confirm.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { mediaCommand } from "./media.js";

vi.mock("../lib/confirm.js", () => ({ confirm: vi.fn() }));

const confirmMock = vi.mocked(confirm);

const item = (overrides: Record<string, unknown> = {}) => ({
    id: "u_abc",
    url: "https://media.pollinations.ai/u_abc",
    contentType: "image/png",
    size: 1234,
    tags: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    source: "uploaded",
    canDelete: true,
    name: "cat.png",
    model: null,
    storedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-31T00:00:00.000Z",
    ...overrides,
});

const generated = item({
    id: "a".repeat(64),
    source: "generated",
    canDelete: false,
    name: null,
    model: "tongyi-mai/z-image-turbo",
});

const page = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
    items,
    nextCursor: null,
    hasMore: false,
    ...overrides,
});

describe("media command", () => {
    let stdout: string[];
    let stderr: string[];

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
        confirmMock.mockReset();
    });

    function prepare(
        handler: (
            url: string,
            init?: RequestInit,
        ) => Response | Promise<Response>,
    ) {
        setKeyOverride("sk_test");
        stdout = [];
        stderr = [];
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            stdout.push(String(value));
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            stderr.push(String(value));
            return true;
        });
        const fetch = vi.fn(async (url: string, init?: RequestInit) =>
            handler(String(url), init),
        );
        vi.stubGlobal("fetch", fetch);
        return fetch;
    }

    const parse = (args: string[]) =>
        mediaCommand.parseAsync(args, { from: "user" });
    const out = () => stdout.join("");
    const err = () => stderr.join("");

    it("lists with filters and prints the API page as JSON", async () => {
        setOutputMode("json");
        const body = page([item()], { nextCursor: "cur2", hasMore: true });
        const fetch = prepare(() => Response.json(body));

        await parse([
            "list",
            "--source",
            "uploaded",
            "--type",
            "image",
            "--search",
            " cat ",
            "--limit",
            "5",
        ]);

        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(String(url)).toBe(
            "https://media.pollinations.ai/media/mine?limit=5&q=cat&source=uploaded&type=image",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
            "Bearer sk_test",
        );
        expect(JSON.parse(out())).toEqual(body);
    });

    it("follows nextCursor with --all until hasMore is false", async () => {
        setOutputMode("json");
        const fetch = prepare((url) =>
            Response.json(
                url.includes("cursor=cur2")
                    ? page([item({ id: "u_def" })])
                    : page([item()], { nextCursor: "cur2", hasMore: true }),
            ),
        );

        await parse(["list", "--all"]);

        expect(fetch).toHaveBeenCalledTimes(2);
        const result = JSON.parse(out());
        expect(result.items.map((entry: { id: string }) => entry.id)).toEqual([
            "u_abc",
            "u_def",
        ]);
        expect(result.hasMore).toBe(false);
        expect(result.nextCursor).toBeNull();
    });

    it("stops --all when the API repeats a cursor", async () => {
        setOutputMode("json");
        const fetch = prepare(() =>
            Response.json(
                page([item()], { nextCursor: "same", hasMore: true }),
            ),
        );

        await parse(["list", "--all"]);

        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("shows name, id, upload date, expiry and time left in human mode", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
        prepare(() =>
            Response.json(
                page([
                    item(),
                    item({
                        id: "u_soon",
                        name: "soon.png",
                        expiresAt: "2026-12-28T00:00:00.000Z",
                    }),
                    item({
                        id: "u_safe",
                        name: "safe.png",
                        expiresAt: "2027-01-30T00:00:00.000Z",
                    }),
                    item({
                        id: "u_expired",
                        name: "old.png",
                        expiresAt: "2026-12-19T00:00:00.000Z",
                    }),
                    generated,
                ]),
            ),
        );

        await parse(["list"]);

        expect(out()).toContain("cat.png");
        expect(out()).toContain("u_abc");
        expect(out()).toContain("2026-12-01 00:00 UTC");
        expect(out()).toContain("2026-12-31 00:00 UTC");
        expect(out()).toContain("11d left");
        expect(out()).toContain("8d left");
        expect(out()).toContain("41d left");
        expect(out()).toContain("expired");
        expect(out()).toContain("tongyi-mai/z-image-turbo");
    });

    it("prints an empty library cleanly in both modes", async () => {
        prepare(() => Response.json(page([])));
        await parse(["list"]);
        expect(err()).toContain("No results.");

        setOutputMode("json");
        await parse(["list"]);
        expect(JSON.parse(out())).toEqual(page([]));
    });

    it("rejects invalid filters and --limit before fetching", async () => {
        for (const args of [
            ["list", "--source", "other"],
            ["list", "--type", "text"],
            ["list", "--limit", "0"],
            ["list", "--limit", "26"],
            ["list", "--limit", "1.5"],
            ["list", "--search", "   "],
            ["list", "--search", "x".repeat(101)],
            ["list", "--all", "--cursor", "abc"],
        ]) {
            const fetch = prepare(() => Response.json(page([])));
            await expect(parse(args)).rejects.toThrow(ExitSignal);
            expect(fetch).not.toHaveBeenCalled();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        }
    });

    it("shows a clear error when the list request fails", async () => {
        setOutputMode("json");
        prepare(() =>
            Response.json(
                { error: "Too many requests" },
                { status: 429, statusText: "Too Many Requests" },
            ),
        );

        await expect(parse(["list"])).rejects.toThrow(ExitSignal);
        expect(err()).toContain("Failed to list your media");
        expect(err()).toContain("429");
        expect(err()).toContain("Too many requests");
    });

    it("extend looks up storedAt and prints old and new expiry", async () => {
        setOutputMode("json");
        const expiresAt = "2027-01-30T00:00:00.000Z";
        const fetch = prepare((_url, init) => {
            if (init?.method === "POST") return Response.json({ expiresAt });
            return Response.json(page([item()]));
        });

        await parse(["extend", "u_abc"]);

        expect(String(fetch.mock.calls[0]?.[0])).toBe(
            "https://media.pollinations.ai/media/mine?limit=25",
        );
        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            "https://media.pollinations.ai/media/u_abc/extend",
        );
        expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
            storedAt: "2026-12-01T00:00:00.000Z",
        });
        expect(JSON.parse(out())).toEqual({
            id: "u_abc",
            previousExpiresAt: "2026-12-31T00:00:00.000Z",
            expiresAt,
        });
    });

    it("extend prints old and new expiry in human mode", async () => {
        prepare((_url, init) => {
            if (init?.method === "POST")
                return Response.json({
                    expiresAt: "2027-01-30T00:00:00.000Z",
                });
            return Response.json(page([item()]));
        });

        await parse(["extend", "u_abc"]);

        expect(err()).toContain("Extended media u_abc");
        expect(err()).toContain("Previous expiry: 2026-12-31 00:00 UTC");
        expect(out()).toContain("2027-01-30 00:00 UTC");
    });

    it("extend accepts --stored-at without listing and encodes the id", async () => {
        setOutputMode("json");
        const fetch = prepare(() =>
            Response.json({ expiresAt: "2027-01-30T00:00:00.000Z" }),
        );

        await parse([
            "extend",
            "u/abc",
            "--stored-at",
            "2026-12-01T00:00:00.000Z",
        ]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0]?.[0])).toBe(
            "https://media.pollinations.ai/media/u%2Fabc/extend",
        );
        expect(JSON.parse(out())).toEqual({
            id: "u/abc",
            previousExpiresAt: null,
            expiresAt: "2027-01-30T00:00:00.000Z",
        });
    });

    it("extend rejects an invalid --stored-at before fetching", async () => {
        const fetch = prepare(() => Response.json({}));
        await expect(
            parse(["extend", "u_abc", "--stored-at", "not-a-date"]),
        ).rejects.toThrow(ExitSignal);
        expect(err()).toContain("--stored-at must be an ISO-8601 timestamp");
        expect(fetch).not.toHaveBeenCalled();
    });

    it("extend fails when the id is not in the library", async () => {
        const fetch = prepare(() => Response.json(page([])));

        await expect(parse(["extend", "missing"])).rejects.toThrow(ExitSignal);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(err()).toContain("not found");
    });

    it("extend surfaces the API's 15-day limit error", async () => {
        prepare((_url, init) => {
            if (init?.method === "POST")
                return Response.json(
                    {
                        error: "Media can only be extended in its final 15 days",
                    },
                    { status: 400, statusText: "Bad Request" },
                );
            return Response.json(page([item()]));
        });

        await expect(parse(["extend", "u_abc"])).rejects.toThrow(ExitSignal);
        expect(err()).toContain("Failed to extend media");
        expect(err()).toContain("final 15 days");
    });

    it("delete asks for confirmation with name and id, then deletes the upload", async () => {
        const prompt = vi
            .fn<(question: string) => Promise<boolean>>()
            .mockImplementation(async (question) => {
                expect(question).toContain("cat.png");
                expect(question).toContain("u_abc");
                return true;
            });
        confirmMock.mockImplementation(prompt);
        const fetch = prepare((url) => {
            if (url.endsWith("/media/mine?limit=25"))
                return Response.json(page([item()]));
            return Response.json({ deleted: true, id: "u_abc" });
        });

        await parse(["delete", "u_abc"]);

        expect(prompt).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            "https://media.pollinations.ai/media/u_abc",
        );
        expect(fetch.mock.calls[1]?.[1]?.method).toBe("DELETE");
        expect(err()).toContain('Deleted upload "cat.png" (u_abc)');
    });

    it("delete --yes skips confirmation and prints the API result as JSON", async () => {
        setOutputMode("json");
        const fetch = prepare((url) => {
            if (url.endsWith("/media/mine?limit=25"))
                return Response.json(page([item()]));
            return Response.json({ deleted: true, id: "u_abc" });
        });

        await parse(["delete", "u_abc", "--yes"]);

        expect(confirmMock).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(out())).toEqual({ id: "u_abc", deleted: true });
    });

    it("delete cancels without confirmation and sends no DELETE", async () => {
        setOutputMode("json");
        confirmMock.mockResolvedValue(false);
        const fetch = prepare(() => Response.json(page([item()])));

        await parse(["delete", "u_abc"]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(out())).toEqual({ id: "u_abc", cancelled: true });
        expect(
            fetch.mock.calls.some((call) => call[1]?.method === "DELETE"),
        ).toBe(false);
    });

    it("delete refuses when confirmation cannot be asked (non-interactive)", async () => {
        confirmMock.mockRejectedValue(
            new Error(
                "Confirmation needs an interactive terminal. Pass --yes to skip it.",
            ),
        );
        const fetch = prepare(() => Response.json(page([item()])));

        await expect(parse(["delete", "u_abc"])).rejects.toThrow(ExitSignal);
        expect(err()).toContain("Pass --yes");
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("delete removes a generated file from the library only", async () => {
        setOutputMode("json");
        const fetch = prepare((url) => {
            if (url.endsWith("/media/mine?limit=25"))
                return Response.json(page([generated]));
            return Response.json({ removed: true, id: generated.id });
        });

        await parse(["delete", generated.id, "--yes"]);

        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            `https://media.pollinations.ai/media/mine/${generated.id}`,
        );
        expect(fetch.mock.calls[1]?.[1]?.method).toBe("DELETE");
        expect(JSON.parse(out())).toEqual({
            id: generated.id,
            removed: true,
        });
    });

    it("delete explains that a generated file stays at its URL", async () => {
        confirmMock.mockImplementation(async (question) => {
            expect(question).toContain("tongyi-mai/z-image-turbo");
            expect(question).toContain(generated.id);
            expect(question).toContain("stays at its URL");
            return true;
        });
        prepare((url) => {
            if (url.endsWith("/media/mine?limit=25"))
                return Response.json(page([generated]));
            return Response.json({ removed: true, id: generated.id });
        });

        await parse(["delete", generated.id]);

        expect(err()).toContain("Removed generated file");
        expect(err()).toContain("stays at its URL");
    });

    it("delete surfaces a 404 for an id that is not found", async () => {
        confirmMock.mockResolvedValue(true);
        prepare(() =>
            Response.json(
                { error: "Media item not found" },
                { status: 404, statusText: "Not Found" },
            ),
        );

        await expect(parse(["delete", "u_missing"])).rejects.toThrow(
            ExitSignal,
        );
        expect(err()).toContain("Failed to delete media");
        expect(err()).toContain("404");
    });

    it("keeps ls and rm as aliases", async () => {
        setOutputMode("json");
        prepare((url) =>
            Response.json(
                url.endsWith("/media/mine?limit=25")
                    ? page([item()])
                    : page([]),
            ),
        );

        await parse(["ls"]);
        expect(JSON.parse(out())).toEqual(page([]));

        prepare((url) => {
            if (url.endsWith("/media/mine?limit=25"))
                return Response.json(page([item()]));
            return Response.json({ deleted: true, id: "u_abc" });
        });
        await parse(["rm", "u_abc", "--yes"]);
        expect(JSON.parse(out())).toEqual({ id: "u_abc", deleted: true });
    });
});
