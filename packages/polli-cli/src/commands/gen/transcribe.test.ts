import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { requireFile } from "../../lib/input-file.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createTranscribeCommand } from "./transcribe.js";

vi.mock("node:fs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs")>()),
    readFileSync: vi.fn(),
}));
vi.mock("../../lib/input-file.js", () => ({ requireFile: vi.fn() }));

const limit = 50 * 1024 * 1024;
const run = () =>
    createTranscribeCommand().parseAsync(["speech.wav"], { from: "user" });

function prepare(fileSize: number, bytes: number) {
    vi.mocked(requireFile).mockReturnValue(fileSize);
    vi.mocked(readFileSync).mockReturnValue(Buffer.alloc(bytes, 1));
    setKeyOverride("sk_test");
    setOutputMode("json");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const fetchMock = vi.fn(async () => Response.json({ text: "hello" }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
}

afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

it("does not read or send a file above the documented transcription limit", async () => {
    const fetchMock = prepare(limit + 1, 4);
    await expect(run()).rejects.toThrow(ExitSignal);
    expect(readFileSync).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
    ["empty audio", 0],
    ["oversized audio", limit + 1],
])("does not send %s discovered after reading", async (_label, bytes) => {
    const fetchMock = prepare(0, bytes);
    await expect(run()).rejects.toThrow(ExitSignal);
    expect(readFileSync).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
    ["a non-empty size-zero source", 0, 4],
    ["a file at the limit", limit, limit],
])("still sends %s", async (_label, fileSize, bytes) => {
    const fetchMock = prepare(fileSize, bytes);
    await run();
    expect(fetchMock).toHaveBeenCalledOnce();
});
