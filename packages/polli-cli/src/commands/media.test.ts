import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { mediaCommand, retryAfterMs, shellQuote } from "./media.js";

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

describe("media command", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    function prepare(
        handler: (
            url: string,
            init?: RequestInit,
        ) => Response | Promise<Response>,
    ) {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const stdout = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        const stderr = vi
            .spyOn(process.stderr, "write")
            .mockImplementation(() => true);
        const fetch = vi.fn(async (url: string, init?: RequestInit) =>
            handler(String(url), init),
        );
        vi.stubGlobal("fetch", fetch);
        return { fetch, stdout, stderr };
    }

    const parse = (args: string[]) =>
        mediaCommand.parseAsync(args, { from: "user" });

    it("lists the library with filters and prints the page as JSON", async () => {
        const page = { items: [item()], nextCursor: "cur2", hasMore: true };
        const { fetch, stdout } = prepare(() => Response.json(page));

        await parse([
            "list",
            "--source",
            "uploaded",
            "--type",
            "image",
            "--search",
            "cat",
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
        expect(JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""))).toEqual(
            page,
        );
    });

    it("follows nextCursor with --all until hasMore is false", async () => {
        const pages: Record<string, unknown> = {
            "": { items: [item()], nextCursor: "cur2", hasMore: true },
            "cur2": {
                items: [item({ id: "u_def" })],
                nextCursor: null,
                hasMore: false,
            },
        };
        const { fetch, stdout } = prepare((url) =>
            Response.json(url.includes("cursor=cur2") ? pages.cur2 : pages[""]),
        );

        await parse(["list", "--all"]);

        expect(fetch).toHaveBeenCalledTimes(2);
        const out = JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""));
        expect(out.items.map((i: { id: string }) => i.id)).toEqual([
            "u_abc",
            "u_def",
        ]);
        expect(out.hasMore).toBe(false);
    });

    it("rejects invalid filters and --limit before fetching", async () => {
        for (const args of [
            ["list", "--source", "other"],
            ["list", "--type", "text"],
            ["list", "--limit", "0"],
            ["list", "--limit", "26"],
            ["list", "--limit", "1.5"],
        ]) {
            const { fetch } = prepare(() => Response.json({}));
            await expect(parse(args)).rejects.toThrow(ExitSignal);
            expect(fetch).not.toHaveBeenCalled();
        }
    });

    it("extend looks up storedAt and posts it", async () => {
        const expiresAt = "2027-01-30T00:00:00.000Z";
        const { fetch, stdout } = prepare((_url, init) => {
            if (init?.method === "POST") return Response.json({ expiresAt });
            return Response.json({
                items: [item()],
                nextCursor: null,
                hasMore: false,
            });
        });

        await parse(["extend", "u_abc"]);

        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            "https://media.pollinations.ai/media/u_abc/extend",
        );
        expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
            storedAt: "2026-12-01T00:00:00.000Z",
        });
        expect(JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""))).toEqual(
            {
                id: "u_abc",
                expiresAt,
            },
        );
    });

    it("extend accepts --stored-at without listing", async () => {
        const { fetch } = prepare(() =>
            Response.json({ expiresAt: "2027-01-30T00:00:00.000Z" }),
        );

        await parse([
            "extend",
            generated.id,
            "--stored-at",
            "2026-12-01T00:00:00.000Z",
        ]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0]?.[0])).toBe(
            `https://media.pollinations.ai/media/${generated.id}/extend`,
        );
    });

    it("extend fails when the id is not in the library", async () => {
        const { fetch, stderr } = prepare(() =>
            Response.json({ items: [], nextCursor: null, hasMore: false }),
        );

        await expect(parse(["extend", "missing"])).rejects.toThrow(ExitSignal);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(stderr.mock.calls.map((c) => c[0]).join("")).toContain(
            "not found",
        );
    });

    it("deletes an upload with DELETE /media/{id}", async () => {
        const { fetch, stdout } = prepare(() =>
            Response.json({ deleted: true, id: "u_abc" }),
        );

        await parse(["delete", "u_abc"]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0]?.[0])).toBe(
            "https://media.pollinations.ai/media/u_abc",
        );
        expect(fetch.mock.calls[0]?.[1]?.method).toBe("DELETE");
        expect(JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""))).toEqual(
            {
                deleted: true,
                id: "u_abc",
            },
        );
    });

    it("removes a generated file from the library when DELETE /media/{id} answers 404", async () => {
        const { fetch, stdout } = prepare((url) => {
            if (url.endsWith("/media/mine")) return Response.json({});
            if (url.endsWith(`/media/mine/${generated.id}`))
                return Response.json({ removed: true, id: generated.id });
            return Response.json(
                { error: "Media item not found" },
                { status: 404 },
            );
        });

        await parse(["delete", generated.id]);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            `https://media.pollinations.ai/media/mine/${generated.id}`,
        );
        expect(JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""))).toEqual(
            {
                removed: true,
                id: generated.id,
            },
        );
    });

    it("fails on a 404 for an id that is not a generated file", async () => {
        const { fetch } = prepare(() =>
            Response.json({ error: "Media item not found" }, { status: 404 }),
        );

        await expect(parse(["delete", "u_missing"])).rejects.toThrow(
            ExitSignal,
        );
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("reads Retry-After as seconds or as an HTTP date", () => {
        expect(retryAfterMs("2")).toBe(2000);
        expect(retryAfterMs(" 0.5 ")).toBe(500);
        expect(
            retryAfterMs(
                "Sun, 27 Dec 2026 10:00:05 GMT",
                Date.parse("2026-12-27T10:00:00Z"),
            ),
        ).toBe(5000);
        expect(retryAfterMs("soon")).toBeNull();
        expect(retryAfterMs(null)).toBeNull();
        expect(retryAfterMs("")).toBeNull();
    });

    it("shell-quotes search text for the More items hint", () => {
        expect(shellQuote("cat")).toBe("cat");
        expect(shellQuote("=cat")).toBe("'=cat'");
        expect(shellQuote('say "hi" $HOME')).toBe(`'say "hi" $HOME'`);
        expect(shellQuote("it's me")).toBe(`'it'\\''s me'`);
    });

    it("list --all waits for Retry-After on 429 and keeps the pages already loaded", async () => {
        vi.useFakeTimers();
        let calls = 0;
        const { fetch, stdout } = prepare(() => {
            calls += 1;
            if (calls === 2) {
                return Response.json(
                    { error: "Rate limit" },
                    { status: 429, headers: { "retry-after": "2" } },
                );
            }
            if (calls === 1) {
                return Response.json({
                    items: [item()],
                    nextCursor: "cur2",
                    hasMore: true,
                });
            }
            return Response.json({
                items: [item({ id: "u_def" })],
                nextCursor: null,
                hasMore: false,
            });
        });

        const promise = parse(["list", "--all"]);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1900);
        expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(200);
        await promise;

        expect(fetch).toHaveBeenCalledTimes(3);
        const out = JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""));
        expect(out.items.map((i: { id: string }) => i.id)).toEqual([
            "u_abc",
            "u_def",
        ]);
    });

    it("stops after three retries when 429 never clears", async () => {
        vi.useFakeTimers();
        const { fetch } = prepare(() =>
            Response.json(
                { error: "Rate limit" },
                { status: 429, headers: { "retry-after": "1" } },
            ),
        );

        const promise = parse(["list"]);
        const failed = expect(promise).rejects.toThrow(ExitSignal);
        await vi.advanceTimersByTimeAsync(10_000);
        await failed;
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("extend retries after Retry-After when the server answers 429", async () => {
        vi.useFakeTimers();
        let posts = 0;
        const expiresAt = "2027-01-30T00:00:00.000Z";
        const { fetch, stdout } = prepare((url) => {
            if (url.endsWith("/extend")) {
                posts += 1;
                if (posts === 1) {
                    return Response.json(
                        { error: "Rate limit" },
                        { status: 429, headers: { "retry-after": "1" } },
                    );
                }
                return Response.json({ expiresAt });
            }
            return Response.json({
                items: [item()],
                nextCursor: null,
                hasMore: false,
            });
        });

        const promise = parse(["extend", "u_abc"]);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1100);
        await promise;

        expect(fetch).toHaveBeenCalledTimes(3);
        expect(JSON.parse(stdout.mock.calls.map((c) => c[0]).join(""))).toEqual(
            { id: "u_abc", expiresAt },
        );
    });

    it("quotes the search text in the More items hint", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        vi.spyOn(process.stdout, "write").mockImplementation(() => true);
        const stderr = vi
            .spyOn(process.stderr, "write")
            .mockImplementation(() => true);
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({
                    items: [item()],
                    nextCursor: "cur2",
                    hasMore: true,
                }),
            ),
        );

        await parse(["list", "--search", 'say "hi" $HOME']);

        const text = stderr.mock.calls.map((c) => c[0]).join("");
        expect(text).toContain(
            `More items: polli media list --search 'say "hi" $HOME' --cursor cur2`,
        );
    });
});
