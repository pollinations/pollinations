import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { mediaCommand, retryAfterMs } from "./media.js";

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

    const stdoutJson = (stdout: { mock: { calls: unknown[][] } }): unknown =>
        JSON.parse(stdout.mock.calls.map((c) => String(c[0])).join(""));

    it("lists the library with filters and prints the page as JSON", async () => {
        const page = { items: [item()], nextCursor: "cur2", hasMore: true };
        const { fetch, stdout } = prepare(() => Response.json(page));

        await parse([
            "list",
            "--source",
            "uploaded",
            "--type",
            "image",
            "--q",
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
        expect(stdoutJson(stdout)).toEqual(page);
    });

    it("rejects invalid --limit, --source, --type and overlong --q before fetching", async () => {
        const { fetch } = prepare(() => Response.json({ items: [] }));

        await expect(parse(["list", "--limit", "26"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
        await expect(parse(["list", "--limit", "0"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
        await expect(
            parse(["list", "--source", "mine"]),
        ).rejects.toBeInstanceOf(ExitSignal);
        await expect(parse(["list", "--type", "gif"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
        await expect(
            parse(["list", "--q", "x".repeat(101)]),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("follows nextCursor with --all until hasMore is false", async () => {
        const first = {
            items: [item({ id: "one" })],
            nextCursor: "cur2",
            hasMore: true,
        };
        const second = {
            items: [item({ id: "two" })],
            nextCursor: null,
            hasMore: false,
        };
        const { fetch, stdout } = prepare((url) =>
            url.includes("cursor=cur2")
                ? Response.json(second)
                : Response.json(first),
        );

        await parse(["list", "--all"]);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(stdoutJson(stdout)).toEqual({
            items: [...first.items, ...second.items],
            nextCursor: null,
            hasMore: false,
        });
    });

    it("extend looks up storedAt in the library and posts it", async () => {
        const found = item({ storedAt: "2026-12-01T00:00:00.000Z" });
        const { fetch, stdout } = prepare((url, init) => {
            if (String(url).includes("/extend")) {
                expect(JSON.parse(String(init?.body))).toEqual({
                    storedAt: found.storedAt,
                });
                return Response.json({
                    expiresAt: "2027-01-15T00:00:00.000Z",
                });
            }
            return Response.json({
                items: [found],
                nextCursor: null,
                hasMore: false,
            });
        });

        await parse(["extend", found.id]);

        expect(String(fetch.mock.calls[1]?.[0])).toBe(
            `https://media.pollinations.ai/media/${found.id}/extend`,
        );
        expect(stdoutJson(stdout)).toEqual({
            id: found.id,
            expiresAt: "2027-01-15T00:00:00.000Z",
        });
    });

    it("extend accepts --stored-at without listing", async () => {
        const { fetch } = prepare(() =>
            Response.json({ expiresAt: "2027-01-15T00:00:00.000Z" }),
        );

        await parse([
            "extend",
            "u_abc",
            "--stored-at",
            "2026-12-01T00:00:00.000Z",
        ]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0]?.[0])).toContain("/extend");
    });

    it("extend fails when the id is not in the library", async () => {
        prepare(() =>
            Response.json({ items: [], nextCursor: null, hasMore: false }),
        );

        await expect(parse(["extend", "missing"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
    });

    it("extend explains a 404 instead of a bare failure", async () => {
        const { stderr } = prepare((_url, init) =>
            init?.method === "POST"
                ? Response.json(
                      { error: "Media item not found" },
                      { status: 404 },
                  )
                : Response.json({
                      items: [item()],
                      nextCursor: null,
                      hasMore: false,
                  }),
        );

        await expect(parse(["extend", "u_abc"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
        expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain(
            "entry missing, expired or replaced",
        );
    });

    it("deletes an upload with DELETE /media/{id} when --yes is given", async () => {
        const { stdout } = prepare((url, init) => {
            if (init?.method === "DELETE") {
                expect(String(url)).toBe(
                    "https://media.pollinations.ai/media/u_abc",
                );
                return Response.json({ deleted: true, id: "u_abc" });
            }
            return Response.json({
                items: [item()],
                nextCursor: null,
                hasMore: false,
            });
        });

        await parse(["delete", "u_abc", "--yes"]);

        expect(stdoutJson(stdout)).toEqual({ id: "u_abc", deleted: true });
    });

    it("refuses a real delete without --yes in a non-interactive shell", async () => {
        const { fetch } = prepare(() =>
            Response.json({
                items: [item()],
                nextCursor: null,
                hasMore: false,
            }),
        );

        await expect(parse(["delete", "u_abc"])).rejects.toBeInstanceOf(
            ExitSignal,
        );
        // Only the library lookup ran; no DELETE was sent.
        expect(
            fetch.mock.calls.filter((c) => c[1]?.method === "DELETE"),
        ).toHaveLength(0);
    });

    it("removes a generated file from the library instead of deleting it", async () => {
        const { stdout } = prepare((url, init) => {
            if (init?.method === "DELETE") {
                expect(String(url)).toBe(
                    `https://media.pollinations.ai/media/mine/${"a".repeat(64)}`,
                );
                return Response.json({
                    removed: true,
                    id: "a".repeat(64),
                });
            }
            return Response.json({
                items: [generated],
                nextCursor: null,
                hasMore: false,
            });
        });

        await parse(["delete", "a".repeat(64)]);

        expect(stdoutJson(stdout)).toEqual({
            id: "a".repeat(64),
            removed: true,
        });
    });

    it("--from-library hides even a deletable upload without deleting it", async () => {
        const { fetch } = prepare((url, init) => {
            if (init?.method === "DELETE") {
                expect(String(url)).toContain("/media/mine/u_abc");
                return Response.json({ removed: true, id: "u_abc" });
            }
            return Response.json({
                items: [item()],
                nextCursor: null,
                hasMore: false,
            });
        });

        await parse(["delete", "u_abc", "--from-library"]);

        expect(
            fetch.mock.calls.some((c) =>
                String(c[0]).includes("/media/mine/u_abc"),
            ),
        ).toBe(true);
    });

    it("delete fails for an id that is not in the library", async () => {
        prepare(() =>
            Response.json({ items: [], nextCursor: null, hasMore: false }),
        );

        await expect(
            parse(["delete", "missing", "--yes"]),
        ).rejects.toBeInstanceOf(ExitSignal);
    });

    it("reads Retry-After as seconds or as an HTTP date", () => {
        const now = Date.parse("2026-12-28T12:00:00.000Z");
        expect(retryAfterMs("60", now)).toBe(60_000);
        expect(retryAfterMs("0", now)).toBe(0);
        expect(retryAfterMs("Mon, 28 Dec 2026 12:01:00 GMT", now)).toBe(60_000);
        expect(retryAfterMs(null, now)).toBe(1_000);
        expect(retryAfterMs("soon", now)).toBe(1_000);
    });

    it("list --all waits out a 429 and keeps the pages already loaded", async () => {
        vi.useFakeTimers();
        const first = {
            items: [item({ id: "one" })],
            nextCursor: "cur2",
            hasMore: true,
        };
        const second = {
            items: [item({ id: "two" })],
            nextCursor: null,
            hasMore: false,
        };
        let pageTwoCalls = 0;
        const { stdout } = prepare((url) => {
            if (!String(url).includes("cursor=cur2"))
                return Response.json(first);
            pageTwoCalls++;
            return pageTwoCalls === 1
                ? Response.json(
                      { error: "Too many media library requests" },
                      { status: 429, headers: { "Retry-After": "0" } },
                  )
                : Response.json(second);
        });

        const run = parse(["list", "--all"]);
        await vi.runAllTimersAsync();
        await run;

        expect(pageTwoCalls).toBe(2);
        expect(stdoutJson(stdout)).toEqual({
            items: [...first.items, ...second.items],
            nextCursor: null,
            hasMore: false,
        });
    });

    it("stops after three retries when 429 never clears", async () => {
        vi.useFakeTimers();
        const { fetch } = prepare(() =>
            Response.json(
                { error: "Too many media library requests" },
                { status: 429, headers: { "Retry-After": "0" } },
            ),
        );

        const run = parse(["list"]);
        const assertion = expect(run).rejects.toBeInstanceOf(ExitSignal);
        await vi.runAllTimersAsync();
        await assertion;

        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("extend retries after Retry-After when the server answers 429", async () => {
        vi.useFakeTimers();
        let extendCalls = 0;
        const { stdout } = prepare((_url, init) => {
            if (init?.method !== "POST")
                return Response.json({
                    items: [item()],
                    nextCursor: null,
                    hasMore: false,
                });
            extendCalls++;
            return extendCalls === 1
                ? Response.json(
                      { error: "Too many media library requests" },
                      { status: 429, headers: { "Retry-After": "0" } },
                  )
                : Response.json({ expiresAt: "2027-01-15T00:00:00.000Z" });
        });

        const run = parse(["extend", "u_abc"]);
        await vi.runAllTimersAsync();
        await run;

        expect(extendCalls).toBe(2);
        expect(stdoutJson(stdout)).toEqual({
            id: "u_abc",
            expiresAt: "2027-01-15T00:00:00.000Z",
        });
    });
});
