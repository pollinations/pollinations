import { afterEach, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import { mediaCommand } from "./media.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});
const date = "2026-12-11T00:00:00.000Z";
it.each([
    [
        "list --q red --cursor abc",
        "GET",
        "mine?q=red&cursor=abc",
        { items: [], nextCursor: "more" },
    ],
    [`extend one ${date}`, "POST", "one/extend", { expiresAt: date }],
    ["delete one --yes", "DELETE", "one", { deleted: true }],
    ["remove one", "DELETE", "mine/one", { removed: true }],
] as const)("media %s", async (args, method, path, result) => {
    setKeyOverride("sk_test");
    setOutputMode("json");
    const fetchMock = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal("fetch", fetchMock);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await mediaCommand.parseAsync(args.split(" "), { from: "user" });
    expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/media/${path}`),
        expect.objectContaining({
            method,
            headers: expect.objectContaining({
                Authorization: "Bearer sk_test",
            }),
            body:
                method === "POST"
                    ? JSON.stringify({ storedAt: date })
                    : undefined,
        }),
    );
    expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual(result);
});
