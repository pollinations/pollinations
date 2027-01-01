import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEDIA_URL } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { mediaCommand } from "./media.js";

vi.mock("../lib/api.js", () => ({
    requireKey: vi.fn(() => "sk_test_key"),
}));

const sampleItem = {
    id: "u_abc123",
    source: "uploaded" as const,
    url: "https://media.pollinations.ai/u_abc123",
    contentType: "image/png",
    size: 2048,
    name: "cat.png",
    tags: [],
    model: null,
    canDelete: true,
    storedAt: "2026-12-01T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-31T00:00:00.000Z",
};

describe("mediaCommand", () => {
    let stdout = "";
    let stderr = "";
    const fetchMock = vi.fn();

    beforeEach(() => {
        stdout = "";
        stderr = "";
        setOutputMode("human");
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            stdout += String(chunk);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            stderr += String(chunk);
            return true;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("lists media items with --json", async () => {
        setOutputMode("json");
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    items: [sampleItem],
                    hasMore: false,
                    nextCursor: null,
                }),
                { status: 200 },
            ),
        );

        await mediaCommand.parseAsync(
            ["list", "--limit", "10", "--source", "uploaded"],
            { from: "user" },
        );

        expect(fetchMock).toHaveBeenCalledWith(
            `${MEDIA_URL}/media/mine?limit=10&source=uploaded`,
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: "Bearer sk_test_key",
                }),
            }),
        );
        expect(JSON.parse(stdout).items).toHaveLength(1);
    });

    it("extends a file using explicit --stored-at", async () => {
        setOutputMode("json");
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ expiresAt: "2027-01-28T00:00:00.000Z" }),
                { status: 200 },
            ),
        );

        await mediaCommand.parseAsync(
            ["extend", "u_abc123", "--stored-at", "2026-12-01T00:00:00.000Z"],
            { from: "user" },
        );

        expect(fetchMock).toHaveBeenCalledWith(
            `${MEDIA_URL}/media/u_abc123/extend`,
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ storedAt: "2026-12-01T00:00:00.000Z" }),
            }),
        );
        expect(JSON.parse(stdout).expiresAt).toBe("2027-01-28T00:00:00.000Z");
    });

    it("deletes an uploaded file and hides a generated file with --generated", async () => {
        setOutputMode("json");
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ deleted: true, id: "u_abc123" }), {
                status: 200,
            }),
        );

        await mediaCommand.parseAsync(["delete", "u_abc123"], { from: "user" });
        expect(fetchMock).toHaveBeenLastCalledWith(
            `${MEDIA_URL}/media/u_abc123`,
            expect.objectContaining({ method: "DELETE" }),
        );

        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ removed: true, id: "gen_1" }), {
                status: 200,
            }),
        );

        await mediaCommand.parseAsync(["delete", "gen_1", "--generated"], {
            from: "user",
        });
        expect(fetchMock).toHaveBeenLastCalledWith(
            `${MEDIA_URL}/media/mine/gen_1`,
            expect.objectContaining({ method: "DELETE" }),
        );
    });

    it("fails when API returns an error", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response("Not found", { status: 404, statusText: "Not Found" }),
        );

        await expect(
            mediaCommand.parseAsync(["delete", "missing"], { from: "user" }),
        ).rejects.toBeInstanceOf(ExitSignal);
        expect(stderr).toContain("404");
    });
});
