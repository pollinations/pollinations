import {
    chmodSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandExists, resolveHomePath, writeTextAtomic } from "./fs.js";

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

describe("writeTextAtomic", () => {
    const tempDirs: string[] = [];
    const makeTempDir = () => {
        const dir = mkdtempSync(join(tmpdir(), "polli-atomic-test-"));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(() => {
        while (tempDirs.length) {
            rmSync(tempDirs.pop() as string, { recursive: true, force: true });
        }
    });

    it("does not follow a pre-existing symlink at the predictable PID temp path", () => {
        const dir = makeTempDir();
        const target = join(dir, "config.json");
        const sentinel = join(dir, "sentinel.txt");
        writeFileSync(sentinel, "untouched");

        const predictableTmp = join(dir, `.config.json.${process.pid}.tmp`);
        symlinkSync(sentinel, predictableTmp);

        writeTextAtomic(target, "secret-token", 0o600);

        expect(readFileSync(sentinel, "utf-8")).toBe("untouched");
        expect(lstatSync(target).isSymbolicLink()).toBe(false);
        expect(readFileSync(target, "utf-8")).toBe("secret-token");
        if (process.platform !== "win32") {
            expect(statSync(target).mode & 0o777).toBe(0o600);
        }
    });

    it("does not inherit permissive mode from a pre-existing predictable temp file", () => {
        const dir = makeTempDir();
        const target = join(dir, "keys.json");
        const predictableTmp = join(dir, `.keys.json.${process.pid}.tmp`);
        writeFileSync(predictableTmp, "stale", { mode: 0o644 });
        if (process.platform !== "win32") chmodSync(predictableTmp, 0o644);

        writeTextAtomic(target, "sk_secret", 0o600);

        expect(readFileSync(target, "utf-8")).toBe("sk_secret");
        if (process.platform !== "win32") {
            expect(statSync(target).mode & 0o777).toBe(0o600);
        }
    });

    it("cleans up the temp file if rename fails", () => {
        const dir = makeTempDir();
        const targetDir = join(dir, "occupied");
        mkdirSync(targetDir);
        writeFileSync(join(targetDir, "file.txt"), "keep");

        expect(() =>
            writeTextAtomic(targetDir, "secret-data", 0o600),
        ).toThrow();
        const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
        expect(leftovers).toEqual([]);
    });
});
