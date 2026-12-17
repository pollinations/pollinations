import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
    BOUNDED_RUNNER,
    cutAtCharacterBoundary,
    MAX_RESULT_CHARS,
    userModule,
} from "./sandbox.js";

/**
 * Execute BOUNDED_RUNNER + userModule(normalizedCode) in a real V8 ES module
 * pair on disk, mirroring DynamicWorkerExecutor's module layout (executor.js
 * dynamically importing ./user.js).
 */
async function executeIsolated(normalizedCode, pollinationsMock = {}) {
    const dir = mkdtempSync(join(tmpdir(), "code-mode-iso-"));
    try {
        writeFileSync(join(dir, "package.json"), '{"type":"module"}');
        writeFileSync(join(dir, "user.js"), userModule(normalizedCode));
        writeFileSync(
            join(dir, "runner.mjs"),
            `export async function run(pollinations) {\n  return await (${BOUNDED_RUNNER})();\n}\n`,
        );
        const mod = await import(pathToFileURL(join(dir, "runner.mjs")).href);
        try {
            return {
                result: await mod.run(pollinationsMock),
                error: undefined,
            };
        } catch (error) {
            return {
                result: undefined,
                error: String(error?.message ?? error),
            };
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
        delete globalThis.pollinations;
    }
}

test("runs valid scripts with trailing semicolons, comments, and pollinations connector", async () => {
    const r1 = await executeIsolated("async () => 1;");
    assert.equal(r1.error, undefined);
    assert.equal(r1.result, "1");

    const r2 = await executeIsolated("async () => 2; // done");
    assert.equal(r2.error, undefined);
    assert.equal(r2.result, "2");

    const r3 = await executeIsolated(
        "async () => (await pollinations.listModels()).map((m) => m.name)",
        { listModels: async () => [{ name: "flux" }] },
    );
    assert.equal(r3.error, undefined);
    assert.equal(r3.result, '["flux"]');
});

test("unbalanced braces cannot escape BOUNDED_RUNNER to return oversized values", async () => {
    // Matches @cloudflare/codemode normalizeCode fallback for unparseable input.
    const normalizedEscape =
        "async () => {\nasync () => 1; }; return 'a'.repeat(100_000); {\n}";
    const escaped = await executeIsolated(normalizedEscape);
    assert.equal(escaped.result, undefined);
    assert.ok(typeof escaped.error === "string" && escaped.error.length > 0);
    assert.ok(escaped.error.length <= MAX_RESULT_CHARS);
    assert.doesNotMatch(escaped.error, /a{1000}/);
});

test("top-level oversized errors in user.js are caught and sliced inside the sandbox", async () => {
    const normalizedThrow =
        "async () => {\nasync () => 1; }\nthrow new Error('x'.repeat(1_000_000));\nasync () => {\n}";
    const thrown = await executeIsolated(normalizedThrow);
    assert.equal(thrown.result, undefined);
    assert.ok(typeof thrown.error === "string" && thrown.error.length > 0);
    assert.ok(
        thrown.error.length <= MAX_RESULT_CHARS,
        `expected error <= ${MAX_RESULT_CHARS}, got ${thrown.error.length}`,
    );
});

test("cutAtCharacterBoundary caps text without splitting astral surrogate pairs", () => {
    const text = `a${"\u{1F600}".repeat(20_000)}`;
    const cut = cutAtCharacterBoundary(text, MAX_RESULT_CHARS);
    assert.ok(cut.length <= MAX_RESULT_CHARS);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false);
});
