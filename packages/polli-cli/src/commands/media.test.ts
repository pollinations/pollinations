import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "../lib/config.js";
import { setKeyOverride } from "../lib/config.js";
import * as outputModule from "../lib/output.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";

const MEDIA = "https://media.pollinations.ai";

const item = {
    id: "upload-1",
    url: `${MEDIA}/upload-1`,
    source: "uploaded" as const,
    createdAt: "2026-12-01T00:00:00.000Z",
    contentType: "image/png",
    size: 1234,
    name: "cat.png",
    tags: [],
    model: null,
    canDelete: true,
    storedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-31T00:00:00.000Z",
};

async function freshMediaCommand() {
    vi.resetModules();
    vi.doMock("../lib/config.js", () => configModule);
    vi.doMock("../lib/output.js", () => outputModule);
    const { mediaCommand } = await import("./media.js");
    return mediaCommand;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
    const fetch = vi.fn(async (url: string, init?: RequestInit) =>
        handler(String(url), init),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

function output(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map(([chunk]) => String(chunk)).join("");
}

let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    setKeyOverride("sk_test");
    setOutputMode("human");
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

describe("media list", () => {
    it("lists files with expiry and sends the library query", async () => {
        const fetch = mockFetch(() =>
            Response.json({
                items: [item],
                nextCursor: "next-1",
                hasMore: true,
            }),
        );

        await (await freshMediaCommand()).parseAsync(
            [
                "list",
                "--limit",
                "10",
                "--search",
                "cat",
                "--source",
                "uploaded",
                "--type",
                "image",
            ],
            { from: "user" },
        );

        expect(fetch).toHaveBeenCalledOnce();
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe(
            `${MEDIA}/media/mine?limit=10&q=cat&source=uploaded&type=image`,
        );
        expect(init?.headers).toMatchObject({
            Authorization: "Bearer sk_test",
        });
        const text = output(stdout);
        expect(text).toContain("upload-1");
        expect(text).toContain(item.expiresAt);
        expect(output(stderr)).toContain("--cursor next-1");
    });

    it("prints the raw page as JSON for scripts", async () => {
        setOutputMode("json");
        const page = { items: [item], nextCursor: null, hasMore: false };
        mockFetch(() => Response.json(page));

        await (await freshMediaCommand()).parseAsync(["list"], {
            from: "user",
        });

        expect(JSON.parse(output(stdout))).toEqual(page);
        expect(output(stderr)).toBe("");
    });

    it("follows every page with --all", async () => {
        const second = {
            ...item,
            id: "upload-2",
            name: "dog.png",
            storedAt: "2026-12-02T00:00:00.000Z",
        };
        const fetch = mockFetch((url) => {
            if (url.includes("cursor=c1")) {
                return Response.json({
                    items: [second],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            return Response.json({
                items: [item],
                nextCursor: "c1",
                hasMore: true,
            });
        });
        setOutputMode("json");

        await (await freshMediaCommand()).parseAsync(["list", "--all"], {
            from: "user",
        });

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(output(stdout))).toEqual({
            items: [item, second],
            nextCursor: null,
            hasMore: false,
        });
    });

    it.each([
        [["list", "--source", "bad"], "--source must be one of"],
        [["list", "--type", "bad"], "--type must be one of"],
        [["list", "--limit", "0"], "--limit must be an integer"],
        [["list", "--limit", "26"], "--limit must be an integer"],
    ])("rejects invalid options %j", async (args, message) => {
        await expect(
            (await freshMediaCommand()).parseAsync(args, { from: "user" }),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(output(stderr)).toContain(message);
    });
});

describe("media extend", () => {
    it("finds the file and posts its storedAt to the extend endpoint", async () => {
        const fetch = mockFetch((url, init) => {
            if (url.includes("/extend")) {
                expect(init?.method).toBe("POST");
                expect(JSON.parse(String(init?.body))).toEqual({
                    storedAt: item.storedAt,
                });
                return Response.json({
                    expiresAt: "2027-01-30T00:00:00.000Z",
                });
            }
            return Response.json({
                items: [item],
                nextCursor: null,
                hasMore: false,
            });
        });
        setOutputMode("json");

        await (await freshMediaCommand()).parseAsync(["extend", item.id], {
            from: "user",
        });

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[1][0]).toBe(`${MEDIA}/media/${item.id}/extend`);
        expect(JSON.parse(output(stdout))).toEqual({
            id: item.id,
            expiresAt: "2027-01-30T00:00:00.000Z",
        });
    });

    it("searches past the first page for an older file", async () => {
        const fetch = mockFetch((url) => {
            if (url.includes("cursor=cursor-2")) {
                return Response.json({
                    items: [item],
                    nextCursor: null,
                    hasMore: false,
                });
            }
            if (url.includes("/extend")) {
                return Response.json({
                    expiresAt: "2027-01-30T00:00:00.000Z",
                });
            }
            return Response.json({
                items: [],
                nextCursor: "cursor-2",
                hasMore: true,
            });
        });

        await (await freshMediaCommand()).parseAsync(["extend", item.id], {
            from: "user",
        });

        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            `${MEDIA}/media/mine?limit=25`,
            `${MEDIA}/media/mine?limit=25&cursor=cursor-2`,
            `${MEDIA}/media/${item.id}/extend`,
        ]);
    });

    it("reports a file that is not in the library", async () => {
        mockFetch(() =>
            Response.json({ items: [], nextCursor: null, hasMore: false }),
        );

        await expect(
            (await freshMediaCommand()).parseAsync(["extend", "missing"], {
                from: "user",
            }),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(output(stderr)).toContain(
            'No file with id "missing" in your library',
        );
    });
});

describe("media delete and remove", () => {
    it("deletes an upload with DELETE /media/:id", async () => {
        const fetch = mockFetch(() =>
            Response.json({ deleted: true, id: item.id }),
        );
        setOutputMode("json");

        await (await freshMediaCommand()).parseAsync(["delete", item.id], {
            from: "user",
        });

        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe(`${MEDIA}/media/${item.id}`);
        expect(init?.method).toBe("DELETE");
        expect(JSON.parse(output(stdout))).toEqual({
            deleted: true,
            id: item.id,
        });
    });

    it("hides a generated file with DELETE /media/mine/:id", async () => {
        const fetch = mockFetch(() =>
            Response.json({ removed: true, id: "generated-1" }),
        );
        setOutputMode("json");

        await (await freshMediaCommand()).parseAsync(
            ["remove", "generated-1"],
            {
                from: "user",
            },
        );

        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe(`${MEDIA}/media/mine/generated-1`);
        expect(init?.method).toBe("DELETE");
    });

    it("prints the API error and exits non-zero", async () => {
        mockFetch(() =>
            Response.json({ error: "Media item not found" }, { status: 404 }),
        );

        await expect(
            (await freshMediaCommand()).parseAsync(["delete", "missing"], {
                from: "user",
            }),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(output(stderr)).toContain("Media item not found");
        expect(output(stderr)).toContain("404");
    });
});
