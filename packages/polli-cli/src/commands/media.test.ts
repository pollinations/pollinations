import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { type MediaItem, mediaCommand } from "./media.js";

const makeItem = (overrides: Partial<MediaItem> = {}): MediaItem => ({
    id: "abc123",
    url: "https://media.pollinations.ai/abc123",
    contentType: "image/png",
    size: 2048,
    tags: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    source: "uploaded",
    canDelete: true,
    name: "cat.png",
    model: null,
    storedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-01-10T00:00:00.000Z",
    ...overrides,
});

const captureStreams = () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        stdout.push(String(chunk));
        return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderr.push(String(chunk));
        return true;
    });
    return {
        stdout: () => stdout.join(""),
        stderr: () => stderr.join(""),
    };
};

describe("media command", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    it("lists media as a table and follows pagination including empty pages", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const out = captureStreams();
        const urls: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
            urls.push(url);
            if (!url.includes("cursor=")) {
                return Response.json({
                    items: [],
                    nextCursor: "cur1",
                    hasMore: true,
                });
            }
            return Response.json({
                items: [
                    makeItem({
                        id: "u1",
                        name: "photo.png",
                        source: "uploaded",
                    }),
                    makeItem({
                        id: "g1",
                        name: null,
                        source: "generated",
                        canDelete: false,
                        size: 1024 * 1024,
                    }),
                ],
                nextCursor: null,
                hasMore: false,
            });
        });

        await mediaCommand.parseAsync(["list"], { from: "user" });

        expect(urls).toEqual([
            "https://media.pollinations.ai/media/mine",
            "https://media.pollinations.ai/media/mine?cursor=cur1",
        ]);
        const table = out.stdout();
        expect(table).toContain("id");
        expect(table).toContain("name");
        expect(table).toContain("source");
        expect(table).toContain("size");
        expect(table).toContain("expires");
        expect(table).toContain("u1");
        expect(table).toContain("photo.png");
        expect(table).toContain("g1");
        expect(table).toContain("generated");
        expect(table).toContain("2027-01-10");
    });

    it("shows a dash for a null size in the table", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const out = captureStreams();
        vi.stubGlobal("fetch", async () =>
            Response.json({
                items: [makeItem({ id: "n1", size: null })],
                nextCursor: null,
                hasMore: false,
            }),
        );

        await mediaCommand.parseAsync(["list"], { from: "user" });

        expect(out.stdout()).toContain("n1");
        expect(out.stdout()).toContain("-");
    });

    it("lists combined pages as JSON and honors --limit", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const out = captureStreams();
        vi.stubGlobal("fetch", async (url: string) => {
            if (!url.includes("cursor=")) {
                return Response.json({
                    items: [makeItem({ id: "a1" }), makeItem({ id: "a2" })],
                    nextCursor: "cur2",
                    hasMore: true,
                });
            }
            return Response.json({
                items: [makeItem({ id: "a3" })],
                nextCursor: null,
                hasMore: false,
            });
        });

        await mediaCommand.parseAsync(["list", "--limit", "2"], {
            from: "user",
        });

        const parsed = JSON.parse(out.stdout()) as MediaItem[];
        expect(parsed.map((i) => i.id)).toEqual(["a1", "a2"]);
    });

    it("extends a media item using storedAt from list", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const out = captureStreams();
        const calls: Array<{ url: string; method?: string; body?: string }> =
            [];
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
            calls.push({
                url,
                method: init?.method,
                body: init?.body ? String(init.body) : undefined,
            });
            if (url.endsWith("/media/mine")) {
                return Response.json({
                    items: [
                        makeItem({
                            id: "ext1",
                            storedAt: "2026-12-05T12:00:00.000Z",
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            return Response.json({ expiresAt: "2027-02-01T00:00:00.000Z" });
        });

        await mediaCommand.parseAsync(["extend", "ext1"], { from: "user" });

        expect(calls[1]).toEqual({
            url: "https://media.pollinations.ai/media/ext1/extend",
            method: "POST",
            body: JSON.stringify({ storedAt: "2026-12-05T12:00:00.000Z" }),
        });
        expect(JSON.parse(out.stdout())).toEqual({
            id: "ext1",
            expiresAt: "2027-02-01T00:00:00.000Z",
        });
    });

    it("reports unchanged expiry when the file has more than 15 days left", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const out = captureStreams();
        vi.stubGlobal("fetch", async (url: string) => {
            if (url.endsWith("/media/mine")) {
                return Response.json({
                    items: [
                        makeItem({
                            id: "ext1",
                            expiresAt: "2027-01-10T00:00:00.000Z",
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            return Response.json({ expiresAt: "2027-01-10T00:00:00.000Z" });
        });

        await mediaCommand.parseAsync(["extend", "ext1"], { from: "user" });

        expect(out.stderr()).toContain("unchanged");
        expect(out.stderr()).not.toContain("extended.");
    });

    it("fails when extending an id not in your media", async () => {
        setKeyOverride("sk_test");
        const out = captureStreams();
        vi.stubGlobal("fetch", async () =>
            Response.json({ items: [], nextCursor: null, hasMore: false }),
        );

        await expect(
            mediaCommand.parseAsync(["extend", "missing"], { from: "user" }),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(out.stderr()).toContain("not found in your media");
    });

    it("deletes uploaded files via DELETE /media/:id", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const out = captureStreams();
        let deletedUrl = "";
        let deletedMethod = "";
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
            if (url.endsWith("/media/mine")) {
                return Response.json({
                    items: [
                        makeItem({
                            id: "up1",
                            source: "uploaded",
                            canDelete: true,
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            deletedUrl = url;
            deletedMethod = init?.method ?? "";
            return Response.json({ deleted: true, id: "up1" });
        });

        await mediaCommand.parseAsync(["delete", "up1"], { from: "user" });

        expect(deletedUrl).toBe("https://media.pollinations.ai/media/up1");
        expect(deletedMethod).toBe("DELETE");
        expect(out.stderr()).toContain("deleted");
    });

    it("removes generated files via DELETE /media/mine/:id", async () => {
        setKeyOverride("sk_test");
        setOutputMode("human");
        const out = captureStreams();
        let deletedUrl = "";
        let deletedMethod = "";
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
            if (url.endsWith("/media/mine")) {
                return Response.json({
                    items: [
                        makeItem({
                            id: "gen1",
                            source: "generated",
                            canDelete: false,
                        }),
                    ],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            deletedUrl = url;
            deletedMethod = init?.method ?? "";
            return Response.json({ deleted: true, id: "gen1" });
        });

        await mediaCommand.parseAsync(["delete", "gen1"], { from: "user" });

        expect(deletedUrl).toBe(
            "https://media.pollinations.ai/media/mine/gen1",
        );
        expect(deletedMethod).toBe("DELETE");
        expect(out.stderr()).toContain("removed from your list");
    });

    for (const status of [401, 403, 404]) {
        it(`fails with status and body on HTTP ${status}`, async () => {
            setKeyOverride("sk_test");
            const out = captureStreams();
            vi.stubGlobal(
                "fetch",
                async () =>
                    new Response(`error body ${status}`, {
                        status,
                        statusText: "Error",
                    }),
            );

            await expect(
                mediaCommand.parseAsync(["list"], { from: "user" }),
            ).rejects.toBeInstanceOf(ExitSignal);
            expect(out.stderr()).toContain(`${status} Error`);
            expect(out.stderr()).toContain(`error body ${status}`);
        });
    }
});
