import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import { mediaCommand } from "./media.js";

const item = (overrides: Record<string, unknown> = {}) => ({
    id: "file-1",
    url: "https://media.pollinations.ai/file-1",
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

const page = (items: unknown[], nextCursor: string | null = null) => ({
    items,
    nextCursor,
    hasMore: nextCursor !== null,
});

describe("media command", () => {
    let out = "";

    const capture = () => {
        out = "";
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            out += String(chunk);
            return true;
        });
    };

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
    });

    it("lists media with its expiry", async () => {
        setKeyOverride("sk_test");
        capture();
        const requests: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
            requests.push(url);
            return Response.json(page([item()]));
        });

        await mediaCommand.parseAsync(["list"], { from: "user" });

        expect(requests[0]).toContain("/media/mine");
        expect(requests[0]).toContain("limit=25");
        expect(out).toContain("file-1");
        expect(out).toContain("cat.png");
        expect(out).toContain("2026-12-31");
    });

    it("prints the raw page as JSON", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        capture();
        vi.stubGlobal("fetch", async () =>
            Response.json(page([item()], "cursor-2")),
        );

        await mediaCommand.parseAsync(["list"], { from: "user" });

        const parsed = JSON.parse(out);
        expect(parsed.items[0].id).toBe("file-1");
        expect(parsed.nextCursor).toBe("cursor-2");
    });

    it("follows the cursor with --all", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        capture();
        const requests: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
            requests.push(url);
            return requests.length === 1
                ? Response.json(page([item()], "cursor-2"))
                : Response.json(page([item({ id: "file-2" })]));
        });

        await mediaCommand.parseAsync(["list", "--all"], { from: "user" });

        expect(requests[1]).toContain("cursor=cursor-2");
        const parsed = JSON.parse(out);
        expect(parsed.items.map((entry: { id: string }) => entry.id)).toEqual([
            "file-1",
            "file-2",
        ]);
    });

    it("extends a file with the storedAt from the library", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        capture();
        const requests: { url: string; method: string; body: unknown }[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({
                url,
                method: init.method ?? "GET",
                body: init.body,
            });
            if (url.includes("/extend")) {
                return Response.json({
                    expiresAt: "2027-01-30T00:00:00.000Z",
                });
            }
            return Response.json(page([item()]));
        });

        await mediaCommand.parseAsync(["keep", "file-1"], { from: "user" });

        const extend = requests.find((request) =>
            request.url.includes("/extend"),
        );
        expect(extend?.method).toBe("POST");
        expect(JSON.parse(String(extend?.body))).toEqual({
            storedAt: "2026-12-01T00:00:00.000Z",
        });
        expect(JSON.parse(out).expiresAt).toBe("2027-01-30T00:00:00.000Z");
    });

    it("extends a file with an explicit --stored-at", async () => {
        setKeyOverride("sk_test");
        const requests: { url: string; body: unknown }[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({ url, body: init.body });
            return Response.json({
                expiresAt: "2027-01-30T00:00:00.000Z",
            });
        });

        await mediaCommand.parseAsync(
            ["keep", "file-1", "--stored-at", "2026-12-01T00:00:00.000Z"],
            { from: "user" },
        );

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toContain("/media/file-1/extend");
        expect(JSON.parse(String(requests[0].body))).toEqual({
            storedAt: "2026-12-01T00:00:00.000Z",
        });
    });

    it("deletes an uploaded file", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        capture();
        const requests: { url: string; method: string }[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({ url, method: init.method ?? "GET" });
            if (init.method === "DELETE") {
                return Response.json({ deleted: true, id: "file-1" });
            }
            return Response.json(page([item()]));
        });

        await mediaCommand.parseAsync(["delete", "file-1"], { from: "user" });

        const deletion = requests.find(
            (request) => request.method === "DELETE",
        );
        expect(deletion?.url).toContain("/media/file-1");
        expect(deletion?.url).not.toContain("/media/mine");
        expect(JSON.parse(out).deleted).toBe(true);
    });

    it("takes a generated file out of the library instead", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        capture();
        const requests: { url: string; method: string }[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            requests.push({ url, method: init.method ?? "GET" });
            if (init.method === "DELETE") {
                return Response.json({ removed: true, id: "file-1" });
            }
            return Response.json(
                page([item({ source: "generated", canDelete: false })]),
            );
        });

        await mediaCommand.parseAsync(["delete", "file-1"], { from: "user" });

        const deletion = requests.find(
            (request) => request.method === "DELETE",
        );
        expect(deletion?.url).toContain("/media/mine/file-1");
        expect(JSON.parse(out).removed).toBe(true);
    });
});
