import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { playAudio } from "./play.js";

vi.mock("node:child_process", () => ({
    spawn: vi.fn(),
    spawnSync: vi.fn(),
}));
vi.mock("node:os", () => ({
    platform: () => "linux",
}));

afterEach(() => vi.resetAllMocks());

function mockInstalledPlayers(
    outcomes: Record<string, number | Error | NodeJS.Signals>,
) {
    vi.mocked(spawnSync).mockImplementation(((
        _cmd: string,
        [name]: string[],
    ) => ({
        status: name in outcomes ? 0 : 1,
    })) as typeof spawnSync);
    vi.mocked(spawn).mockImplementation(((cmd: string) => {
        const child = new EventEmitter();
        queueMicrotask(() => {
            const outcome = outcomes[cmd];
            if (outcome instanceof Error) child.emit("error", outcome);
            else if (typeof outcome === "string")
                child.emit("exit", null, outcome);
            else child.emit("exit", outcome, null);
        });
        return child;
    }) as typeof spawn);
}

it("tries another installed player when the first fails", async () => {
    mockInstalledPlayers({ ffplay: 1, mpv: 0, mpg123: 0 });

    await expect(playAudio("speech.mp3")).resolves.toBe(true);
    expect(vi.mocked(spawn).mock.calls.map(([cmd]) => cmd)).toEqual([
        "ffplay",
        "mpv",
    ]);
});

it("skips unavailable players and tries the next one after a launch error", async () => {
    mockInstalledPlayers({ mpv: new Error("launch failed"), mpg123: 0 });

    await expect(playAudio("speech.mp3")).resolves.toBe(true);
    expect(vi.mocked(spawn).mock.calls.map(([cmd]) => cmd)).toEqual([
        "mpv",
        "mpg123",
    ]);
});

it("returns false when every available player fails", async () => {
    mockInstalledPlayers({ ffplay: 1, mpg123: 2 });

    await expect(playAudio("speech.mp3")).resolves.toBe(false);
    expect(vi.mocked(spawn).mock.calls.map(([cmd]) => cmd)).toEqual([
        "ffplay",
        "mpg123",
    ]);
});

it("does not start another player when playback is interrupted by a signal", async () => {
    mockInstalledPlayers({ ffplay: "SIGINT", mpv: 0 });

    await expect(playAudio("speech.mp3")).resolves.toBe(false);
    expect(vi.mocked(spawn).mock.calls.map(([cmd]) => cmd)).toEqual(["ffplay"]);
});
