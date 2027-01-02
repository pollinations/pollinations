import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import {
    mediaCommand,
    normalizeMediaId,
    parseRetryAfterMs,
    shellQuote,
} from "./media.js";

const ID = "a".repeat(64);

const item = (overrides: Record<string, unknown> = {}) => ({
    id: ID,
    url: `https://media.pollinations.ai/${ID}`,
    contentType: "image/jpeg",
    size: 116247,
    tags: [],
    createdAt: "2027-01-02T14:57:54.000Z",
    source: "generated",
    canDelete: false,
    name: null,
    model: "black-forest-labs/flux.1-schnell",
    storedAt: "2027-01-02T14:57:54.351Z",
    expiresAt: "2027-02-01T14:57:54.000Z",
    ...overrides,
});

function page(
    items: ReturnType<typeof item>[],
    nextCursor: string | null = null,
) {
    return Response.json({ items, nextCursor, hasMore: nextCursor !== null });
}

function prepare(mode: "human" | "json" = "json") {
    setKeyOverride("sk_test");
    setOutputMode(mode);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

function mockFetch(
    handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
    const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
        handler(String(url), init ?? {}),
    );
    vi.stubGlobal("fetch", fn);
    return fn;
}

const stdout = () =>
    vi
        .mocked(process.stdout.write)
        .mock.calls.map(([chunk]) => String(chunk))
        .join("");

const stderr = () =>
    vi
        .mocked(process.stderr.write)
        .mock.calls.map(([chunk]) => String(chunk))
        .join("");

function requestUrl(call: unknown[]): URL {
    return new URL(String(call[0]));
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

describe("media helpers", () => {
    it("parses Retry-After seconds and HTTP dates", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2027-01-02T00:00:00.000Z"));
        expect(parseRetryAfterMs("2")).toBe(2000);
        expect(parseRetryAfterMs("0")).toBe(0);
        expect(parseRetryAfterMs("Sat, 02 Jan 2027 00:00:05 GMT")).toBe(5000);
        expect(parseRetryAfterMs("Sat, 02 Jan 2027 00:00:00 GMT")).toBe(0);
        expect(parseRetryAfterMs("soon")).toBeNull();
        expect(parseRetryAfterMs(null)).toBeNull();
    });

    it("quotes arguments safely for the shell", () => {
        expect(shellQuote("cat")).toBe("cat");
        expect(shellQuote('say "hi" $HOME')).toBe(`'say "hi" $HOME'`);
        expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    });

    it("accepts ids and URLs on the configured media host", () => {
        expect(normalizeMediaId("abc")).toBe("abc");
        expect(normalizeMediaId(` https://media.pollinations.ai/${ID} `)).toBe(
            ID,
        );
        expect(
            normalizeMediaId(`https://media.pollinations.ai/${ID}?download=1`),
        ).toBe(ID);
        prepare();
        expect(() => normalizeMediaId(`https://example.com/${ID}`)).toThrow(
            ExitSignal,
        );
        expect(stderr()).toContain(
            "Media URL must be on https://media.pollinations.ai",
        );
    });
});

describe("media list", () => {
    it("sends filters and renders the page as JSON", async () => {
        prepare("json");
        const data = {
            items: [item()],
            nextCursor: "next",
            hasMore: true,
        };
        const fetch = mockFetch(() => Response.json(data));

        await mediaCommand.parseAsync(
            [
                "list",
                "--search",
                "cat photo",
                "--source",
                "uploaded",
                "--type",
                "image",
                "--limit",
                "5",
                "--cursor",
                "abc",
            ],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        const url = requestUrl(fetch.mock.calls[0] ?? []);
        expect(`${url.origin}${url.pathname}`).toBe(
            "https://media.pollinations.ai/media/mine",
        );
        expect(Object.fromEntries(url.searchParams)).toEqual({
            limit: "5",
            cursor: "abc",
            q: "cat photo",
            source: "uploaded",
            type: "image",
        });
        const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
        expect(headers.get("authorization")).toBe("Bearer sk_test");
        expect(headers.get("x-polli-client")).toMatch(/^cli\//);
        expect(JSON.parse(stdout())).toEqual(data);
        // The pagination hint is for humans; JSON keeps stdout and stderr clean.
        expect(stderr()).toBe("");
    });

    it("follows cursors through empty pages with --all and keeps filters", async () => {
        prepare("json");
        const first = item({ id: "first" });
        const second = item({ id: "second" });
        let call = 0;
        const fetch = mockFetch(() => {
            call++;
            if (call === 1) {
                return page([first], "c2");
            }
            if (call === 2) {
                return page([], "c3");
            }
            return page([second]);
        });

        await mediaCommand.parseAsync(
            [
                "list",
                "--source",
                "generated",
                "--type",
                "audio",
                "--search",
                "music",
                "--limit",
                "2",
                "--all",
            ],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(3);
        for (const [i, callArgs] of fetch.mock.calls.entries()) {
            const params = requestUrl(callArgs).searchParams;
            expect(params.get("limit")).toBe("2");
            expect(params.get("q")).toBe("music");
            expect(params.get("source")).toBe("generated");
            expect(params.get("type")).toBe("audio");
            expect(params.get("cursor")).toBe(
                i === 0 ? null : i === 1 ? "c2" : "c3",
            );
        }
        expect(JSON.parse(stdout())).toEqual({
            items: [first, second],
            nextCursor: null,
            hasMore: false,
        });
    });

    it.each([
        ["missing nextCursor", [page1(null)], /missing nextCursor/],
        [
            "repeated cursor",
            [page1("same"), page1("same")],
            /repeated a cursor/,
        ],
    ])(
        "fails on %s instead of looping or returning partial results",
        async (_name, pages, message) => {
            prepare("json");
            let call = 0;
            const fetch = mockFetch(() => pages[call++] ?? page([]));
            await expect(
                mediaCommand.parseAsync(["list", "--all"], { from: "user" }),
            ).rejects.toThrow(ExitSignal);
            expect(stderr()).toMatch(message);
            expect(fetch).toHaveBeenCalledTimes(pages.length);
            expect(stdout()).toBe("");
        },
    );

    it("prints a human table and a shell-safe continuation hint", async () => {
        prepare("human");
        const data = {
            items: [item({ name: "cat.png", source: "uploaded" })],
            nextCursor: "next token'$",
            hasMore: true,
        };
        mockFetch(() => Response.json(data));
        const search = `say "hi" $HOME it's`;

        await mediaCommand.parseAsync(
            [
                "list",
                "--search",
                search,
                "--source",
                "uploaded",
                "--limit",
                "3",
            ],
            { from: "user" },
        );

        expect(stdout()).toContain(ID);
        expect(stdout()).toContain("2027-02-01T14:57:54Z");
        expect(stdout()).toContain("cat.png");
        expect(stderr()).toContain(
            `More items: polli media list --search 'say "hi" $HOME it'\\''s' --source uploaded --limit 3 --cursor 'next token'\\''$'`,
        );
    });

    it("retries a 429 while collecting pages", async () => {
        prepare("json");
        const first = item({ id: "first" });
        const second = item({ id: "second" });
        let call = 0;
        const fetch = mockFetch(() => {
            call++;
            if (call === 1) return page([first], "c2");
            if (call === 2) {
                return Response.json(
                    { error: "Too many requests" },
                    { status: 429, headers: { "Retry-After": "0" } },
                );
            }
            return page([second]);
        });

        await mediaCommand.parseAsync(["list", "--all"], { from: "user" });

        expect(fetch).toHaveBeenCalledTimes(3);
        expect(JSON.parse(stdout()).items).toEqual([first, second]);
    });

    it("gives up after three retries", async () => {
        prepare("json");
        const fetch = mockFetch(() =>
            Response.json(
                { error: "Too many requests" },
                { status: 429, headers: { "Retry-After": "0" } },
            ),
        );

        await expect(
            mediaCommand.parseAsync(["list"], { from: "user" }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).toHaveBeenCalledTimes(4);
        expect(stderr()).toContain("429 Too many requests");
    });

    it.each([
        [["--limit", "0"], "--limit must be a whole number from 1 to 25"],
        [["--limit", "26"], "--limit must be a whole number from 1 to 25"],
        [["--limit", "1.5"], "--limit must be a whole number from 1 to 25"],
        [["--source", "other"], "--source must be 'uploaded' or 'generated'"],
        [
            ["--type", "text"],
            "--type must be one of: image, video, audio, other",
        ],
    ])("rejects invalid option %j before fetching", async (args, message) => {
        prepare();
        const fetch = mockFetch(() => page([]));
        await expect(
            mediaCommand.parseAsync(["list", ...args], { from: "user" }),
        ).rejects.toThrow(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
        expect(stderr()).toContain(message);
    });
});

function page1(nextCursor: string | null) {
    return Response.json({
        items: [],
        nextCursor,
        hasMore: true,
    });
}

describe("media extend", () => {
    it("looks up storedAt across pages, then extends the item", async () => {
        prepare("json");
        const target = item({ storedAt: "2027-01-02T14:57:54.351Z" });
        const calls: Array<[string, RequestInit]> = [];
        mockFetch((url, init) => {
            calls.push([url, init]);
            const parsed = new URL(url);
            if (parsed.pathname.endsWith("/extend")) {
                return Response.json({ expiresAt: "2027-02-15T14:57:54.000Z" });
            }
            if (parsed.searchParams.get("cursor") === "c2") {
                return page([target]);
            }
            return page([item({ id: "other" })], "c2");
        });

        await mediaCommand.parseAsync(["extend", ID], { from: "user" });

        expect(calls).toHaveLength(3);
        expect(calls[0]?.[0]).toBe(
            "https://media.pollinations.ai/media/mine?limit=25",
        );
        expect(calls[1]?.[0]).toBe(
            "https://media.pollinations.ai/media/mine?limit=25&cursor=c2",
        );
        expect(calls[2]?.[0]).toBe(
            `https://media.pollinations.ai/media/${ID}/extend`,
        );
        expect(calls[2]?.[1]?.method).toBe("POST");
        expect(JSON.parse(String(calls[2]?.[1]?.body))).toEqual({
            storedAt: target.storedAt,
        });
        expect(JSON.parse(stdout())).toEqual({
            id: ID,
            expiresAt: "2027-02-15T14:57:54.000Z",
        });
    });

    it("accepts a media URL and --stored-at without listing", async () => {
        prepare("human");
        const fetch = mockFetch(() =>
            Response.json({ expiresAt: "2027-02-15T14:57:54.000Z" }),
        );

        await mediaCommand.parseAsync(
            [
                "extend",
                `https://media.pollinations.ai/${ID}`,
                "--stored-at",
                "2027-01-02T14:57:54.351Z",
            ],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[0]).toBe(
            `https://media.pollinations.ai/media/${ID}/extend`,
        );
        expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
            storedAt: "2027-01-02T14:57:54.351Z",
        });
        expect(stderr()).toContain(`Expires 2027-02-15T14:57:54.000Z: ${ID}`);
    });

    it("retries a 429 on extend", async () => {
        prepare("json");
        let call = 0;
        const fetch = mockFetch(() => {
            call++;
            if (call === 1) {
                return Response.json(
                    { error: "Too many requests" },
                    { status: 429, headers: { "Retry-After": "0" } },
                );
            }
            return Response.json({ expiresAt: "2027-02-15T14:57:54.000Z" });
        });

        await mediaCommand.parseAsync(
            ["extend", ID, "--stored-at", "2027-01-02T14:57:54.351Z"],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(stdout())).toEqual({
            id: ID,
            expiresAt: "2027-02-15T14:57:54.000Z",
        });
    });

    it("fails without calling extend when the item is not in the library", async () => {
        prepare();
        const fetch = mockFetch(() => page([]));

        await expect(
            mediaCommand.parseAsync(["extend", ID], { from: "user" }),
        ).rejects.toThrow(ExitSignal);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(stderr()).toContain(`Media item not found: ${ID}`);
    });
});

describe("media delete", () => {
    it("deletes an upload via DELETE /media/{id}", async () => {
        prepare("json");
        const fetch = mockFetch(() => Response.json({ deleted: true, id: ID }));

        await mediaCommand.parseAsync(["delete", ID], { from: "user" });

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[0]).toBe(
            `https://media.pollinations.ai/media/${ID}`,
        );
        expect(fetch.mock.calls[0]?.[1]?.method).toBe("DELETE");
        expect(JSON.parse(stdout())).toEqual({ deleted: true, id: ID });
    });

    it("removes a generated file from the library when DELETE /media/{id} answers 404", async () => {
        prepare("json");
        const fetch = mockFetch((url) => {
            if (url.endsWith(`/media/${ID}`)) {
                return Response.json(
                    { error: "Media item not found" },
                    { status: 404 },
                );
            }
            return Response.json({ removed: true, id: ID });
        });

        await mediaCommand.parseAsync(
            ["delete", `https://media.pollinations.ai/${ID}`],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledTimes(2);
        const [first, second] = fetch.mock.calls;
        expect(first?.[0]).toBe(`https://media.pollinations.ai/media/${ID}`);
        expect(second?.[0]).toBe(
            `https://media.pollinations.ai/media/mine/${ID}`,
        );
        expect(first?.[1]?.method).toBe("DELETE");
        expect(second?.[1]?.method).toBe("DELETE");
        expect(JSON.parse(stdout())).toEqual({ removed: true, id: ID });
    });

    it("does not fall back when the media belongs to someone else", async () => {
        prepare();
        const fetch = mockFetch(() =>
            Response.json(
                { error: "You do not own this media item" },
                { status: 403 },
            ),
        );

        await expect(
            mediaCommand.parseAsync(["delete", ID], { from: "user" }),
        ).rejects.toThrow(ExitSignal);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(stderr()).toContain("403 You do not own this media item");
    });

    it("retries a 429 on delete", async () => {
        prepare("json");
        let call = 0;
        const fetch = mockFetch(() => {
            call++;
            if (call === 1) {
                return Response.json(
                    { error: "Too many requests" },
                    { status: 429, headers: { "Retry-After": "0" } },
                );
            }
            return Response.json({ deleted: true, id: ID });
        });

        await mediaCommand.parseAsync(["delete", ID], { from: "user" });

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(stdout())).toEqual({ deleted: true, id: ID });
    });
});
