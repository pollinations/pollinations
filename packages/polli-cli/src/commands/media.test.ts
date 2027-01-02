import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEDIA_URL, setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { mediaCommand } from "./media.js";

const request = vi.fn<typeof fetch>();
const run = (...args: string[]) =>
    mediaCommand.parseAsync(args, { from: "user" });
const storedAt = "2026-11-20T10:00:00.000Z";
const expiresAt = "2026-12-20T10:00:00.000Z";
const item = {
    id: "u_7.cover",
    source: "uploaded",
    name: "cover.jpg",
    storedAt,
    expiresAt,
};
const empty = { items: [], hasMore: true, nextCursor: "next+page" };
let output = "";

beforeEach(() => {
    setKeyOverride("sk_test");
    setOutputMode("json");
    output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        output += String(value);
        return true;
    });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubGlobal("fetch", request.mockReset());
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

describe("media library", () => {
    it("preserves pagination in JSON and encodes filters", async () => {
        request.mockResolvedValueOnce(Response.json(empty));
        await run(
            "list",
            "--cursor",
            "a+b",
            "--limit",
            "2",
            "--search",
            "a & b",
            "--source",
            "uploaded",
            "--type",
            "image",
        );
        expect(JSON.parse(output)).toEqual(empty);
        const [url, init] = request.mock.calls[0];
        expect(String(url)).toBe(
            `${MEDIA_URL}/media/mine?limit=2&cursor=a%2Bb&q=a+%26+b&source=uploaded&type=image`,
        );
        expect(init?.headers).toMatchObject({
            Authorization: "Bearer sk_test",
        });
    });

    it("prints the ID and expiry in the human table", async () => {
        setOutputMode("human");
        request.mockResolvedValueOnce(
            Response.json({ items: [item], hasMore: false, nextCursor: null }),
        );
        await run("list");
        expect(output).toContain(item.id);
        expect(output).toContain(expiresAt);
    });

    it("finds the exact version past an empty page without retrieving the public file", async () => {
        request
            .mockResolvedValueOnce(Response.json(empty))
            .mockResolvedValueOnce(
                Response.json({
                    items: [item],
                    hasMore: false,
                    nextCursor: null,
                }),
            )
            .mockResolvedValueOnce(Response.json({ expiresAt }));
        await run("extend", `${MEDIA_URL}/${item.id}`);
        expect(request.mock.calls.map(([url]) => url)).toEqual([
            `${MEDIA_URL}/media/mine?limit=25`,
            `${MEDIA_URL}/media/mine?limit=25&cursor=next%2Bpage`,
            `${MEDIA_URL}/media/${item.id}/extend`,
        ]);
        expect(request.mock.calls[2][1]).toMatchObject({
            method: "POST",
            body: JSON.stringify({ storedAt }),
        });
        expect(JSON.parse(output)).toEqual({ expiresAt });
    });

    it("does not retry a rejected version against the replacement", async () => {
        request.mockResolvedValueOnce(
            Response.json({ error: "missing" }, { status: 404 }),
        );
        await expect(
            run("extend", item.id, "--stored-at", storedAt),
        ).rejects.toMatchObject({ status: 404 });
        expect(request).toHaveBeenCalledTimes(1);
        expect(output).toBe("");
    });

    it.each([
        ["delete", "/media/", "deleted"],
        ["hide", "/media/mine/", "removed"],
    ])(
        "requires explicit confirmation for %s and uses only its own route",
        async (command, path, field) => {
            await expect(run(command, item.id)).rejects.toBeInstanceOf(
                ExitSignal,
            );
            expect(request).not.toHaveBeenCalled();
            const response = { id: item.id, [field]: true };
            request.mockResolvedValueOnce(Response.json(response));
            await run(command, item.id, "--yes");
            expect(request).toHaveBeenCalledWith(
                MEDIA_URL + path + item.id,
                expect.objectContaining({ method: "DELETE" }),
            );
            expect(JSON.parse(output)).toEqual(response);
        },
    );

    it.each(["..", "mine/abc", "https://example.com/cover", "a?b"])(
        "rejects invalid IDs before any request: %s",
        async (id) => {
            await expect(run("delete", id, "--yes")).rejects.toBeInstanceOf(
                ExitSignal,
            );
            expect(request).not.toHaveBeenCalled();
        },
    );
});
