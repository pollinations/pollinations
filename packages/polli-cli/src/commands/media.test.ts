import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { ExitSignal, setOutputMode } from "../lib/output.js";
import { formatSize, mediaCommand, parseMediaId } from "./media.js";

const item = (overrides: Record<string, unknown> = {}) => ({
    id: "abc123",
    url: "https://media.pollinations.ai/abc123",
    contentType: "image/png",
    size: 1536,
    tags: [],
    createdAt: "2026-12-20T00:00:00.000Z",
    source: "uploaded",
    canDelete: true,
    name: "cat.png",
    model: null,
    storedAt: "2026-12-20T00:00:00.000Z",
    expiresAt: "2027-01-19T00:00:00.000Z",
    ...overrides,
});

const page = (items: unknown[], nextCursor: string | null = null) => ({
    items,
    nextCursor,
    hasMore: nextCursor !== null,
});

interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
}

let calls: Call[] = [];
let stdout = "";
let stderr = "";

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping for assertions
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

const stubFetch = (handler: (call: Call) => Response | Promise<Response>) => {
    vi.stubGlobal(
        "fetch",
        async (url: string, init: RequestInit = {}): Promise<Response> => {
            const call: Call = {
                url,
                method: init.method ?? "GET",
                headers: (init.headers ?? {}) as Record<string, string>,
                body:
                    typeof init.body === "string"
                        ? JSON.parse(init.body)
                        : init.body,
            };
            calls.push(call);
            return handler(call);
        },
    );
};

const run = async (args: string[]) => {
    stdout = "";
    stderr = "";
    await mediaCommand.parseAsync(args, { from: "user" });
    return { stdout: plain(stdout), stderr: plain(stderr) };
};

describe("media command", () => {
    beforeAll(() => {
        // Commander errors (bad --source choice etc.) must throw, not exit.
        mediaCommand.exitOverride();
        for (const sub of mediaCommand.commands) sub.exitOverride();
    });

    beforeEach(() => {
        vi.spyOn(process.stdout, "write").mockImplementation(((
            chunk: string,
        ) => {
            stdout += chunk;
            return true;
        }) as typeof process.stdout.write);
        vi.spyOn(process.stderr, "write").mockImplementation(((
            chunk: string,
        ) => {
            stderr += chunk;
            return true;
        }) as typeof process.stderr.write);
        setKeyOverride("sk_test");
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setKeyOverride(undefined);
        setOutputMode("human");
        calls = [];
        // Commander keeps option values between parses of the same command.
        for (const sub of mediaCommand.commands) {
            for (const name of [
                "limit",
                "cursor",
                "search",
                "source",
                "type",
                "all",
                "storedAt",
            ]) {
                sub.setOptionValue(name, undefined);
            }
        }
    });

    it("parses ids and file URLs, rejects the rest locally", () => {
        expect(parseMediaId("abc123")).toBe("abc123");
        expect(parseMediaId("https://media.pollinations.ai/abc123")).toBe(
            "abc123",
        );
        expect(
            parseMediaId(
                "https://media.pollinations.ai/u_x/my.file?download=1",
            ),
        ).toBe("my.file");
        for (const bad of [
            "",
            "a/b",
            "a b",
            "https://media.pollinations.ai/",
        ]) {
            expect(() => parseMediaId(bad)).toThrow(ExitSignal);
        }
    });

    it("formats sizes for the table", () => {
        expect(formatSize(null)).toBe("-");
        expect(formatSize(512)).toBe("512 B");
        expect(formatSize(1536)).toBe("1.5 KB");
        expect(formatSize(5 * 1024 * 1024)).toBe("5.0 MB");
    });

    it("lists media as JSON with filters and auth", async () => {
        setOutputMode("json");
        stubFetch(() => Response.json(page([item()], "cursor-2")));

        const { stdout: out } = await run([
            "list",
            "--limit",
            "5",
            "--source",
            "uploaded",
            "--type",
            "image",
            "--search",
            "cat",
        ]);

        expect(calls).toHaveLength(1);
        const url = new URL(calls[0].url);
        expect(url.pathname).toBe("/media/mine");
        expect(Object.fromEntries(url.searchParams)).toEqual({
            limit: "5",
            q: "cat",
            source: "uploaded",
            type: "image",
        });
        expect(calls[0].headers.Authorization).toBe("Bearer sk_test");
        const data = JSON.parse(out);
        expect(data.items[0].id).toBe("abc123");
        expect(data.items[0].expiresAt).toBe("2027-01-19T00:00:00.000Z");
        expect(data.nextCursor).toBe("cursor-2");
        expect(data.hasMore).toBe(true);
    });

    it("lists media as a human table with expiry and a next-page hint", async () => {
        stubFetch(() => Response.json(page([item()], "cursor-2")));

        const { stdout: out, stderr: err } = await run(["list"]);

        expect(out).toContain("cat.png");
        expect(out).toContain("uploaded");
        expect(out).toContain("1.5 KB");
        expect(out).toContain("2027-01-19");
        expect(err).toContain("--cursor cursor-2");
    });

    it("follows cursors with --all", async () => {
        setOutputMode("json");
        stubFetch((call) =>
            Response.json(
                call.url.includes("cursor=cursor-2")
                    ? page([item({ id: "def456", name: "dog.png" })])
                    : page([item()], "cursor-2"),
            ),
        );

        const { stdout: out } = await run(["list", "--all"]);

        expect(calls).toHaveLength(2);
        expect(new URL(calls[0].url).searchParams.get("limit")).toBe("25");
        const data = JSON.parse(out);
        expect(data.items.map((entry: { id: string }) => entry.id)).toEqual([
            "abc123",
            "def456",
        ]);
        expect(data.hasMore).toBe(false);
        expect(data.nextCursor).toBeNull();
    });

    it("rejects bad list options before any request", async () => {
        stubFetch(() => Response.json(page([])));
        await expect(run(["list", "--limit", "26"])).rejects.toThrow(
            ExitSignal,
        );
        await expect(run(["list", "--search", "  "])).rejects.toThrow(
            ExitSignal,
        );
        await expect(run(["list", "--source", "bogus"])).rejects.toThrow();
        expect(calls).toHaveLength(0);
    });

    it("extends with --stored-at in one request", async () => {
        setOutputMode("json");
        stubFetch(() =>
            Response.json({ expiresAt: "2027-01-28T00:00:00.000Z" }),
        );

        const { stdout: out } = await run([
            "extend",
            "https://media.pollinations.ai/abc123",
            "--stored-at",
            "2026-12-20T00:00:00.000Z",
        ]);

        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe("POST");
        expect(new URL(calls[0].url).pathname).toBe("/media/abc123/extend");
        expect(calls[0].body).toEqual({
            storedAt: "2026-12-20T00:00:00.000Z",
        });
        expect(JSON.parse(out)).toEqual({
            id: "abc123",
            expiresAt: "2027-01-28T00:00:00.000Z",
        });
    });

    it("extends by finding storedAt in the library", async () => {
        stubFetch((call) => {
            if (call.method === "POST") {
                return Response.json({
                    expiresAt: "2027-02-15T00:00:00.000Z",
                });
            }
            return Response.json(
                call.url.includes("cursor=cursor-2")
                    ? page([item()])
                    : page([item({ id: "other" })], "cursor-2"),
            );
        });

        const { stderr: err } = await run(["extend", "abc123"]);

        expect(calls.map((call) => call.method)).toEqual([
            "GET",
            "GET",
            "POST",
        ]);
        expect(calls[2].body).toEqual({
            storedAt: "2026-12-20T00:00:00.000Z",
        });
        expect(err).toContain("Extended abc123 to 2027-02-15");
    });

    it("fails to extend an id that is not in the library, without posting", async () => {
        stubFetch(() => Response.json(page([item({ id: "other" })])));

        await expect(run(["extend", "missing"])).rejects.toThrow(ExitSignal);
        expect(calls.every((call) => call.method === "GET")).toBe(true);
        expect(plain(stderr)).toContain("not found in your library");
    });

    it("rejects a bad --stored-at before any request", async () => {
        stubFetch(() => Response.json({ expiresAt: "2027-01-28T00:00:00Z" }));
        await expect(
            run(["extend", "abc123", "--stored-at", "not-a-date"]),
        ).rejects.toThrow(ExitSignal);
        expect(calls).toHaveLength(0);
    });

    it("deletes an upload", async () => {
        setOutputMode("json");
        stubFetch(() => Response.json({ deleted: true, id: "abc123" }));

        const { stdout: out } = await run(["delete", "abc123"]);

        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe("DELETE");
        expect(new URL(calls[0].url).pathname).toBe("/media/abc123");
        expect(JSON.parse(out)).toEqual({ deleted: true, id: "abc123" });
    });

    it("removes a generated file from the library when delete 404s", async () => {
        stubFetch((call) =>
            new URL(call.url).pathname.startsWith("/media/mine/")
                ? Response.json({ removed: true, id: "abc123" })
                : Response.json(
                      { error: "Media item not found" },
                      { status: 404 },
                  ),
        );

        const { stderr: err } = await run(["delete", "abc123"]);

        expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
            "/media/abc123",
            "/media/mine/abc123",
        ]);
        expect(err).toContain("Removed abc123 from your library");
        expect(err).toContain("stays at its URL until it expires");
    });

    it("fails when neither delete nor remove finds the id", async () => {
        stubFetch(() =>
            Response.json({ error: "Media item not found" }, { status: 404 }),
        );

        await expect(run(["delete", "missing"])).rejects.toThrow(ExitSignal);
        expect(calls).toHaveLength(2);
        expect(plain(stderr)).toContain("Media item not found: missing");
    });

    it("does not fall back on a 403 delete", async () => {
        stubFetch(() =>
            Response.json(
                { error: "You do not own this media item" },
                { status: 403 },
            ),
        );

        await expect(run(["delete", "abc123"])).rejects.toThrow(ExitSignal);
        expect(calls).toHaveLength(1);
        expect(plain(stderr)).toContain("You do not own this media item");
    });
});
