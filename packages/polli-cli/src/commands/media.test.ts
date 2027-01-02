import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const storedAt = "2026-12-01T01:02:03.000Z";
const expiresAt = "2026-12-31T01:02:03.000Z";
const page = {
    items: [
        {
            id: "u_test",
            source: "uploaded",
            name: "photo\n.png",
            storedAt,
            expiresAt,
            canDelete: true,
        },
    ],
    hasMore: true,
    nextCursor: "next",
};
const requests: {
    method: string | undefined;
    url: string | undefined;
    body: string;
}[] = [];
const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer sk_test") res.statusCode = 401;
    if (req.url === "/media/stale/extend") res.statusCode = 404;
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    if (query.get("q") === "empty" && !query.has("cursor")) {
        res.end(JSON.stringify({ ...page, items: [], nextCursor: "a+b/=" }));
        return;
    }
    if (query.get("q") === "empty" && query.has("cursor")) {
        res.end(JSON.stringify({ ...page, hasMore: false, nextCursor: null }));
        return;
    }
    if (query.get("q") === "limited" && query.has("cursor"))
        res.statusCode = 429;
    if (query.get("q") === "missing") {
        res.end(JSON.stringify({ ...page, nextCursor: null }));
        return;
    }
    const data =
        req.method === "GET"
            ? page
            : req.method === "POST"
              ? { expiresAt }
              : req.url?.startsWith("/media/mine/")
                ? { removed: true }
                : { deleted: true };
    res.end(
        JSON.stringify(res.statusCode === 200 ? data : { error: "Not found" }),
    );
});

let run: (args: string[], json?: boolean) => Promise<string>;
beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("No local port");
    vi.stubEnv("POLLINATIONS_MEDIA_URL", `http://127.0.0.1:${address.port}`);
    const { mediaCommand } = await import("./media.js");
    const { setKeyOverride, MEDIA_URL } = await import("../lib/config.js");
    const { setOutputMode } = await import("../lib/output.js");
    if (MEDIA_URL !== `http://127.0.0.1:${address.port}`)
        throw new Error("Expected local media host");
    setKeyOverride("sk_test");
    run = async (args, json = true) => {
        setOutputMode(json ? "json" : "human");
        let output = "";
        vi.spyOn(process.stdout, "write").mockImplementation((s) => {
            output += String(s);
            return true;
        });
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            await mediaCommand.parseAsync(args, { from: "user" });
            return output;
        } catch (error) {
            expect(output).toBe("");
            throw error;
        } finally {
            vi.restoreAllMocks();
        }
    };
});
afterAll(() => {
    server.close();
    vi.unstubAllEnvs();
});
beforeEach(() => {
    requests.length = 0;
});

it("preserves the page envelope and encodes filters", async () => {
    const result = await run([
        "list",
        "--limit",
        "5",
        "--cursor",
        "next",
        "--query",
        "A & B",
        "--source",
        "uploaded",
        "--type",
        "image",
    ]);
    expect(JSON.parse(result)).toEqual(page);
    expect(requests[0]).toEqual({
        method: "GET",
        url: "/media/mine?limit=5&cursor=next&q=A+%26+B&source=uploaded&type=image",
        body: "",
    });
});

it("follows an empty page and preserves filters and opaque cursor characters", async () => {
    const result = await run([
        "list",
        "--all",
        "--query",
        "empty",
        "--source",
        "uploaded",
    ]);
    expect(JSON.parse(result)).toEqual({
        ...page,
        hasMore: false,
        nextCursor: null,
    });
    expect(requests.map((r) => r.url)).toEqual([
        "/media/mine?limit=20&q=empty&source=uploaded",
        "/media/mine?limit=20&q=empty&source=uploaded&cursor=a%2Bb%2F%3D",
    ]);
});

it("fails instead of claiming completeness on a repeated or missing cursor", async () => {
    await expect(run(["list", "--all"])).rejects.toThrow("exit 1");
    expect(requests).toHaveLength(2);
    await expect(run(["list", "--all", "--query", "missing"])).rejects.toThrow(
        "exit 1",
    );
    expect(requests).toHaveLength(3);
});

it("does not emit partial JSON when a later page fails", async () => {
    await expect(run(["list", "--all", "--query", "limited"])).rejects.toThrow(
        "429",
    );
    expect(requests).toHaveLength(2);
});

it("shows the expiry and stored version without printing control characters", async () => {
    const result = await run(["list"], false);
    expect(result).toContain(expiresAt);
    expect(result).toContain(storedAt);
    expect(result).toContain("photo .png");
});

it("renews the selected version and surfaces a stale version error", async () => {
    expect(
        JSON.parse(await run(["extend", "u_test", "--stored-at", storedAt])),
    ).toEqual({ expiresAt });
    expect(requests[0]).toEqual({
        method: "POST",
        url: "/media/u_test/extend",
        body: JSON.stringify({ storedAt }),
    });
    await expect(
        run(["extend", "stale", "--stored-at", storedAt]),
    ).rejects.toThrow("404");
});

it("distinguishes hiding a generation from permanently deleting an upload", async () => {
    expect(JSON.parse(await run(["remove", "generated"]))).toEqual({
        removed: true,
    });
    expect(JSON.parse(await run(["delete", "u_test", "--yes"]))).toEqual({
        deleted: true,
    });
    expect(requests).toEqual([
        { method: "DELETE", url: "/media/mine/generated", body: "" },
        { method: "DELETE", url: "/media/u_test", body: "" },
    ]);
});

it("does not send unconfirmed deletes, path traversal or bad limits", async () => {
    await expect(run(["delete", "u_test"])).rejects.toThrow("exit 1");
    await expect(run(["delete", "..", "--yes"])).rejects.toThrow("exit 1");
    await expect(run(["list", "--limit", "26"])).rejects.toThrow("exit 1");
    expect(requests).toEqual([]);
});
