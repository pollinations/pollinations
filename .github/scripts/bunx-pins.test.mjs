import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const workflowsDir = join(repository, ".github/workflows");

// bunx, unlike npx, has no lockfile anchor in this repository: an unpinned
// invocation resolves the *latest* version live from npm at run time inside
// jobs that hold write scopes and secrets. Every invocation must therefore
// be version-pinned (or the package declared in a manifest, which bunx then
// resolves locally).
async function collectManifestPackages(dir, depth = 0, acc = new Set()) {
    if (depth > 3) return acc;
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return acc;
    }
    for (const entry of entries) {
        if (
            entry.isDirectory() &&
            entry.name !== "node_modules" &&
            entry.name !== ".git"
        ) {
            await collectManifestPackages(
                join(dir, entry.name),
                depth + 1,
                acc,
            );
        } else if (entry.name === "package.json") {
            try {
                const manifest = JSON.parse(
                    await readFile(join(dir, entry.name), "utf8"),
                );
                for (const section of [
                    "dependencies",
                    "devDependencies",
                    "optionalDependencies",
                ]) {
                    for (const name of Object.keys(manifest[section] || {})) {
                        acc.add(name);
                    }
                }
            } catch {
                // Malformed manifests are not this test's concern.
            }
        }
    }
    return acc;
}

const manifestPackages = await collectManifestPackages(repository);

function bunxInvocations(text) {
    return [...text.matchAll(/(^|\s)bunx\s+([^\s&|;'"<>)]+)/g)]
        .map((match) => ({
            pkg: match[2],
            line: text.slice(0, match.index).split("\n").length,
        }))
        .filter(({ line }) => {
            const source = text.split("\n")[line - 1]?.trim() ?? "";
            return !source.startsWith("#"); // comments, not invocations
        });
}

test("every bunx invocation in workflows is version-pinned or manifest-declared", async () => {
    const files = (await readdir(workflowsDir)).filter((name) =>
        name.endsWith(".yml"),
    );
    assert.ok(files.length > 0, "workflow directory must be readable");
    for (const file of files) {
        const text = await readFile(join(workflowsDir, file), "utf8");
        for (const { pkg, line } of bunxInvocations(text)) {
            if (pkg === "bunx") continue;
            if (/@\d+\.\d+\.\d+/.test(pkg)) continue;
            assert.ok(
                manifestPackages.has(pkg),
                `${file}:${line}: \`bunx ${pkg}\` is neither version-pinned nor declared in any package.json; bunx would fetch the latest version live from npm inside a write-scoped, secrets-carrying job. Pin it (as repo-polli-assistant.yml does) or declare it in a manifest with a lockfile.`,
            );
        }
    }
});

const autoFix = await readFile(
    new URL("../workflows/repo-auto-fix-polli-issues.yml", import.meta.url),
    "utf8",
);

test("auto-fix router starts from a pinned claude-code-router version", () => {
    assert.match(
        autoFix,
        /bunx @musistudio\/claude-code-router@2\.0\.0 start/,
    );
    assert.doesNotMatch(
        autoFix,
        /bunx @musistudio\/claude-code-router(?!@2\.0\.0)\s+start/,
    );
});

test("auto-fix router config is built with jq, never a raw token splice", () => {
    assert.match(autoFix, /jq -n --arg key "\$POLLINATIONS_TOKEN"/);
    // The jq build references the secret as $POLLINATIONS_TOKEN (no braces);
    // a ${POLLINATIONS_TOKEN} splice back into a quoted echo/JSON string is
    // exactly the raw-shell-string pattern this guard forbids.
    assert.doesNotMatch(autoFix, /\$\{POLLINATIONS_TOKEN\}/);
});

// The setup script must remain parseable Bash after the jq block.
const bash =
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";

test("auto-fix setup run block parses in Bash", () => {
    const setup = autoFix
        .split(/^ {6}run: \|\r?\n/m)
        .find((block) => block.includes("claude-code-router"));
    assert.ok(setup, "auto-fix workflow must contain the router setup script");
    const script = setup
        .split(/^ {4,6}(?:- name:|[-\s]\w|runs-on:|env:|steps:|- uses:)/m)[0]
        .replace(/^ {10}/gm, "")
        .replace(/\r\n/g, "\n");
    const result = spawnSync(bash, ["-n"], {
        input: script,
        encoding: "utf8",
    });
    assert.equal(
        result.status,
        0,
        result.error?.message || result.stderr,
    );
});
