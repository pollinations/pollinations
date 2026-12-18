import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandExists, resolveHomePath } from "./fs.js";

describe("harness home paths", () => {
    const home = resolve("test-home");

    it.each([
        ["~", home],
        ["~/agent", join(home, "agent")],
        ["~\\agent", join(home, "agent")],
        ["~/agent/../config", join(home, "config")],
        ["agent", resolve("agent")],
        [home, home],
        ["~other/agent", resolve("~other/agent")],
        [" ~/agent ", resolve(" ~/agent ")],
    ])(
        "resolves %s without changing caller whitespace rules",
        (path, expected) => {
            expect(resolveHomePath(home, path)).toBe(expected);
        },
    );
});

describe("commandExists", () => {
    const tempDirs: string[] = [];
    const makeTempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-fs-test-"));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(() => {
        while (tempDirs.length) {
            rmSync(tempDirs.pop() as string, { recursive: true, force: true });
        }
    });

    it("does not treat a directory on PATH or fallbacks as an executable", () => {
        const binDir = makeTempDir();
        const dirName = process.platform === "win32" ? "mytool.cmd" : "mytool";
        const dirEntry = join(binDir, dirName);
        mkdirSync(dirEntry);

        const env: NodeJS.ProcessEnv =
            process.platform === "win32"
                ? { PATH: binDir, PATHEXT: ".cmd" }
                : { PATH: binDir };

        expect(commandExists("mytool", env)).toBe(false);
        expect(commandExists("missing", { PATH: "" }, [dirEntry])).toBe(false);
    });

    it("returns true for an executable file on PATH", () => {
        const binDir = makeTempDir();
        const fileName = process.platform === "win32" ? "mytool.cmd" : "mytool";
        const fileEntry = join(binDir, fileName);
        writeFileSync(fileEntry, "#!/bin/sh\nexit 0\n");
        if (process.platform !== "win32") chmodSync(fileEntry, 0o755);

        const env: NodeJS.ProcessEnv =
            process.platform === "win32"
                ? { PATH: binDir, PATHEXT: ".cmd" }
                : { PATH: binDir };

        expect(commandExists("mytool", env)).toBe(true);
    });
});
