#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const CHANGED_PATHS = [
    "*.js",
    "*.ts",
    "*.jsx",
    "*.tsx",
    "*.json",
    "*.jsonc",
    ":(exclude,glob)**/package-lock.json",
    ":(exclude,glob)**/node_modules/**",
    ":(exclude,glob)**/dist/**",
    ":(exclude,glob)**/build/**",
    ":(exclude,glob)**/.next/**",
    ":(exclude,glob)**/.cache/**",
    ":(exclude,glob)**/out/**",
    ":(exclude,glob)**/secrets/**",
];

export function changedFiles(cwd = process.cwd(), baseRef = "origin/main") {
    const result = spawnSync(
        "git",
        [
            "diff",
            "--diff-filter=d",
            "--name-only",
            "-z",
            baseRef,
            "--",
            ...CHANGED_PATHS,
        ],
        { cwd, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(
            result.stderr?.trim() ||
                `git diff exited with status ${result.status}`,
        );
    }
    return (result.stdout ?? "")
        .split("\0")
        .filter(Boolean)
        .map((path) => `./${path}`);
}

export const BATCH_SIZE = 100;

export function biomeArgs(files, extraArgs = []) {
    return [
        "check",
        "--write",
        "--no-errors-on-unmatched",
        ...files,
        ...extraArgs,
    ];
}

export function formatChanged({
    cwd = process.cwd(),
    baseRef = "origin/main",
    spawn = spawnSync,
    argv = process.argv.slice(2),
} = {}) {
    const files = changedFiles(cwd, baseRef);
    if (files.length === 0) {
        console.log("No changed files to format.");
        return 0;
    }

    let status = 0;
    for (let i = 0; i < files.length; i += BATCH_SIZE) {
        const args = biomeArgs(files.slice(i, i + BATCH_SIZE), argv);
        // Biome's Node entry works on every platform and avoids the .cmd wrappers
        // on Windows, which need a shell.
        const result = spawn(
            process.execPath,
            [
                resolve(
                    cwd,
                    "node_modules",
                    "@biomejs",
                    "biome",
                    "bin",
                    "biome",
                ),
                ...args,
            ],
            { cwd, stdio: "inherit", shell: false },
        );
        if (result.error) throw result.error;
        if (result.status !== 0 && status === 0) {
            status = result.status ?? 1;
        }
    }
    return status;
}

if (resolve(process.argv[1] ?? "") === resolve(import.meta.filename)) {
    try {
        process.exitCode = formatChanged();
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
