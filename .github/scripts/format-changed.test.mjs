import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { biomeArgs, changedFiles, formatChanged } from "./format-changed.mjs";

const roots = [];
after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function repoWithChanges(parent = tmpdir()) {
    const cwd = mkdtempSync(join(parent, "format-changed-"));
    roots.push(cwd);
    git(cwd, "init", "-q");
    git(cwd, "config", "user.email", "test@example.com");
    git(cwd, "config", "user.name", "Test");

    for (const [path, content] of [
        ["src/keep.ts", "export const keep = 1;\n"],
        ["src/bad name.js", "export const name = 1;\n"],
        ["src/removed.ts", "export const removed = 1;\n"],
        ["packages/sdk/package-lock.json", "{}\n"],
        ["packages/sdk/dist/output.js", "export const built = 1;\n"],
        ["enter.pollinations.ai/secrets/dev.json", "{}\n"],
        ["docs/notes.md", "# Notes\n"],
    ]) {
        mkdirSync(join(cwd, path, ".."), { recursive: true });
        writeFileSync(join(cwd, path), content);
    }
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "base");

    writeFileSync(join(cwd, "src/keep.ts"), "export const keep = 2;\n");
    writeFileSync(join(cwd, "src/bad name.js"), "export const name = 2;\n");
    writeFileSync(join(cwd, "src/new.json"), "{}\n");
    git(cwd, "add", "src/new.json");
    unlinkSync(join(cwd, "src/removed.ts"));
    writeFileSync(
        join(cwd, "packages/sdk/dist/output.js"),
        "export const built = 2;\n",
    );
    writeFileSync(join(cwd, "enter.pollinations.ai/secrets/dev.json"), "{}");
    writeFileSync(join(cwd, "docs/notes.md"), "# Notes changed\n");
    return cwd;
}

test("collects changed files with CI's filters and NUL-safe paths", () => {
    const cwd = repoWithChanges();
    assert.deepEqual(changedFiles(cwd, "HEAD"), [
        "./src/bad name.js",
        "./src/keep.ts",
        "./src/new.json",
    ]);
});

test("passes changed files to Biome as separate arguments", () => {
    const cwd = repoWithChanges();
    const calls = [];
    const status = formatChanged({
        cwd,
        baseRef: "HEAD",
        argv: [],
        spawn: (binary, args, options) => {
            calls.push({ binary, args, options });
            return { status: 0 };
        },
    });

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].binary, process.execPath);
    assert.equal(
        calls[0].args[0],
        join(cwd, "node_modules", "@biomejs", "biome", "bin", "biome"),
    );
    assert.equal(calls[0].options.shell, false);
    assert.deepEqual(
        calls[0].args.slice(1),
        biomeArgs(["./src/bad name.js", "./src/keep.ts", "./src/new.json"]),
    );
});

test("passes extra CLI arguments through to Biome", () => {
    const cwd = repoWithChanges();
    const calls = [];
    const status = formatChanged({
        cwd,
        baseRef: "HEAD",
        argv: ["--unsafe"],
        spawn: (binary, args, options) => {
            calls.push({ binary, args, options });
            return { status: 0 };
        },
    });

    assert.equal(status, 0);
    assert.deepEqual(calls[0].args.slice(1), [
        "check",
        "--write",
        "--no-errors-on-unmatched",
        "./src/bad name.js",
        "./src/keep.ts",
        "./src/new.json",
        "--unsafe",
    ]);
});

test("passes a repo path with a space to Biome unchanged", () => {
    const parent = mkdtempSync(join(tmpdir(), "format changed-"));
    roots.push(parent);
    const cwd = repoWithChanges(parent);
    const calls = [];
    const status = formatChanged({
        cwd,
        baseRef: "HEAD",
        argv: [],
        spawn: (binary, args, options) => {
            calls.push({ binary, args, options });
            return { status: 0 };
        },
    });

    assert.equal(status, 0);
    assert.equal(calls[0].binary, process.execPath);
    assert.equal(
        calls[0].args[0],
        join(cwd, "node_modules", "@biomejs", "biome", "bin", "biome"),
    );
    assert.deepEqual(
        calls[0].args.slice(1),
        biomeArgs(["./src/bad name.js", "./src/keep.ts", "./src/new.json"]),
    );
    assert.equal(calls[0].options.shell, false);
});
