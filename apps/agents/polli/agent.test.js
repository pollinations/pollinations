import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const { systemPrompt } = JSON.parse(
    readFileSync(new URL("agent.json", import.meta.url), "utf8"),
);
const tracked = execFileSync("git", ["ls-files"], {
    encoding: "utf8",
    cwd: new URL("../../../", import.meta.url),
    maxBuffer: 1 << 28,
}).split("\n");

test("system prompt stays under 8000 characters", () => {
    assert.ok(systemPrompt.length < 8000, String(systemPrompt.length));
});

test("every repo folder named in the prompt is tracked", () => {
    const folders = [
        ...systemPrompt.matchAll(/`([\w.-]+(?:\/[\w.-]+)*\/)`/g),
    ].map((match) => match[1]);
    assert.ok(folders.length >= 8);
    for (const folder of folders)
        assert.ok(
            tracked.some((file) => file.startsWith(folder)),
            `${folder} has no tracked files`,
        );
});
