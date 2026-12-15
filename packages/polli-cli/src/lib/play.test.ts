import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, spawnSyncMock } = vi.hoisted(() => ({
    spawnMock: vi.fn(),
    spawnSyncMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
    spawn: spawnMock,
    spawnSync: spawnSyncMock,
}));

vi.mock("node:os", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:os")>();
    return { ...actual, platform: () => "linux" };
});

import { playAudio } from "./play.js";

const fakeChild = (
    outcome:
        | { type: "exit"; code: number | null; signal?: NodeJS.Signals | null }
        | { type: "error" },
) => {
    const child = new EventEmitter();
    queueMicrotask(() => {
        if (outcome.type === "error") child.emit("error", new Error("boom"));
        else child.emit("exit", outcome.code, outcome.signal ?? null);
    });
    return child;
};

const setInstalled = (...commands: string[]) => {
    spawnSyncMock.mockImplementation((_probe: string, args: string[]) => ({
        status: commands.includes(args[0]) ? 0 : 1,
    }));
};

const mockPlayers = (...outcomes: Array<Parameters<typeof fakeChild>[0]>) => {
    let index = 0;
    spawnMock.mockImplementation(() => fakeChild(outcomes[index++]));
};

describe("playAudio", () => {
    beforeEach(() => {
        spawnMock.mockReset();
        spawnSyncMock.mockReset();
    });

    it("falls back to the next installed player after a failed exit", async () => {
        setInstalled("ffplay", "mpv", "mpg123");
        mockPlayers({ type: "exit", code: 1 }, { type: "exit", code: 0 });

        await expect(playAudio("track.mp3")).resolves.toBe(true);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        expect(spawnMock.mock.calls[0][0]).toBe("ffplay");
        expect(spawnMock.mock.calls[1][0]).toBe("mpv");
    });

    it("falls back after a spawn error", async () => {
        setInstalled("ffplay", "mpv");
        mockPlayers({ type: "error" }, { type: "exit", code: 0 });

        await expect(playAudio("track.mp3")).resolves.toBe(true);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        expect(spawnMock.mock.calls[1][0]).toBe("mpv");
    });

    it("does not start another player after an interrupt", async () => {
        setInstalled("ffplay", "mpv", "mpg123");
        mockPlayers({ type: "exit", code: null, signal: "SIGINT" });

        await expect(playAudio("track.mp3")).resolves.toBe(false);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(spawnMock.mock.calls[0][0]).toBe("ffplay");
    });

    it("tries every installed player and returns false when all fail", async () => {
        setInstalled("ffplay", "mpv", "mpg123");
        mockPlayers(
            { type: "exit", code: 1 },
            { type: "exit", code: 1 },
            { type: "exit", code: 1 },
        );

        await expect(playAudio("track.mp3")).resolves.toBe(false);
        expect(spawnMock.mock.calls.map((call) => call[0])).toEqual([
            "ffplay",
            "mpv",
            "mpg123",
        ]);
    });

    it("returns false without spawning when no player is installed", async () => {
        setInstalled();

        await expect(playAudio("track.mp3")).resolves.toBe(false);
        expect(spawnMock).not.toHaveBeenCalled();
    });
});
