#!/usr/bin/env node
/**
 * Offline audit: quadratic blowup in possibleTrailingControlLength() in
 * gen.pollinations.ai/src/text/cohereCommandAPlus.ts (reached from
 * sanitizeCohereResponse <- generateTextPortkey.ts:181-183 for the live
 * paid model cohere/command-a-plus).
 *
 * The old helper re-strips whole control tokens from the front of the
 * content for EVERY suffix index: a completion of k whole control tokens
 * plus one trailing non-token char performs ~k*(k+1)/2 token strips
 * (quadratic). The leading "x" below is required: push() strips leading
 * control tokens via stripBoundaryControlTokens(start) before the helper
 * runs, so a completion that begins directly with the token run is
 * defused; an attacker (or a degenerate repetition loop) just needs any
 * non-token byte in front — models emit one naturally. This test measures
 * the degenerate completion
 *     "x" + "<|END_TEXT|>".repeat(k) + "x"
 * at k = 5,000 and k = 20,000 and asserts:
 *   1. complexity: t(20k) / t(5k) < 8  (linear-ish ≈ 4, quadratic ≈ 16)
 *   2. wall-clock: t(20k) < 2,000 ms
 *
 * It also asserts byte-identical outputs between the module under test and
 * an inline ORACLE that reproduces the ORIGINAL (pre-fix) implementation
 * (algorithm verbatim, TS annotations stripped for .mjs), across the
 * output-contract cases (no control tokens; full trailing token; partial
 * trailing prefix; multiple tokens then partial; token with trailing
 * garbage) plus a deterministic randomized differential corpus.
 *
 * Run standalone (from the monorepo root or anywhere):
 *   node gen.pollinations.ai/test/text/cohereCommandAPlus-quadratic.test.mjs
 *
 * The audit bundles the REAL module with esbuild 0.28.2 + the package
 * tsconfig (gen.pollinations.ai/tsconfig.json), stubbing the unresolvable
 * `eventsource-parser/stream` import from a local node_modules directory
 * (the `import type { ChatCompletion } from "./types.js"` is type-only and
 * is erased at compile time; types.ts is copied alongside anyway). The
 * bundled copy is verified byte-identical via sha256 before running.
 *
 * Exits non-zero on any failure: RED on the pristine (buggy) module,
 * GREEN after the linear right-to-left fix.
 *
 * NOTE for vitest: this file deliberately registers only a *skipped* test
 * when loaded under vitest — the audit needs node:child_process/esbuild,
 * which are unavailable in the workers pool. Run it standalone with node.
 */
// All node:* imports are lazy (inside main()) so importing this file in a
// host without node module support stays side-effect free.

// ---------------------------------------------------------------------------
// ORACLE: the ORIGINAL (pre-fix) sanitizer logic, copied from
// gen.pollinations.ai/src/text/cohereCommandAPlus.ts @ upstream main
// 4378408810 (lines 7-98), with TypeScript annotations stripped for .mjs —
// the algorithm is verbatim. The fix must keep byte-identical outputs vs this.
// ---------------------------------------------------------------------------
const COHERE_CONTROL_TOKENS = [
    "<|START_THINKING|>",
    "<|END_THINKING|>",
    "<|START_TEXT|>",
    "<|END_TEXT|>",
    "<|START_RESPONSE|>",
    "<|END_RESPONSE|>",
];

function stripBoundaryControlTokens(text, boundary) {
    let cleaned = text;
    while (true) {
        const token = COHERE_CONTROL_TOKENS.find((value) =>
            boundary === "start"
                ? cleaned.startsWith(value)
                : cleaned.endsWith(value),
        );
        if (!token) return cleaned;
        cleaned =
            boundary === "start"
                ? cleaned.slice(token.length)
                : cleaned.slice(0, -token.length);
    }
}

function possibleTrailingControlLength(text) {
    for (let index = 0; index < text.length; index += 1) {
        let remaining = text.slice(index);
        while (remaining) {
            const token = COHERE_CONTROL_TOKENS.find((value) =>
                remaining.startsWith(value),
            );
            if (!token) break;
            remaining = remaining.slice(token.length);
        }
        if (
            !remaining ||
            COHERE_CONTROL_TOKENS.some((value) => value.startsWith(remaining))
        ) {
            return text.length - index;
        }
    }
    return 0;
}

class CohereContentSanitizer {
    constructor() {
        this.pending = "";
        this.atStart = true;
    }

    push(text) {
        this.pending += text;

        if (this.atStart) {
            this.pending = stripBoundaryControlTokens(this.pending, "start");
            if (!this.pending) return "";
            if (
                COHERE_CONTROL_TOKENS.some((token) =>
                    token.startsWith(this.pending),
                )
            ) {
                return "";
            }
            this.atStart = false;
        }

        const retainedLength = possibleTrailingControlLength(this.pending);
        const ready =
            retainedLength > 0
                ? this.pending.slice(0, -retainedLength)
                : this.pending;
        this.pending =
            retainedLength > 0 ? this.pending.slice(-retainedLength) : "";
        return ready;
    }

    finish() {
        let ready = this.pending;
        if (this.atStart) ready = stripBoundaryControlTokens(ready, "start");
        ready = stripBoundaryControlTokens(ready, "end");
        this.pending = "";
        this.atStart = false;
        return ready;
    }
}

function sanitizeContent(text) {
    const sanitizer = new CohereContentSanitizer();
    return sanitizer.push(text) + sanitizer.finish();
}

const oracleSanitizeContent = sanitizeContent;
// ---------------------------------------------------------------------------

/** Drive the real module through its public entry point. */
function makeModuleSanitize(sanitizeCohereResponse) {
    return (content) => {
        const completion = {
            choices: [{ message: { role: "assistant", content } }],
        };
        sanitizeCohereResponse(completion);
        return completion.choices[0].message.content;
    };
}

/** Per-call ms for one input, looping fast inputs for a measurable total. */
function measureMsPerCall(run) {
    const estimates = [];
    for (let round = 0; round < 2; round += 1) {
        const started = process.hrtime.bigint();
        let calls = 0;
        let elapsedMs = 0;
        do {
            run();
            calls += 1;
            elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        } while (elapsedMs < 150 && calls < 400);
        estimates.push(elapsedMs / calls);
        if (elapsedMs > 2000) break; // one slow call is a clear enough signal
    }
    return Math.min(...estimates);
}

function fmtInt(n) {
    return n.toLocaleString("en-US");
}
function fmtMs(n) {
    return `${n >= 100 ? n.toFixed(0) : n.toFixed(3)} ms`;
}

// Deterministic PRNG (mulberry32) — reproducible corpus.
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function buildCorpus() {
    const rand = mulberry32(0xc0ffee01);
    const alphabet = [..."<|>_ENDTARTXSPROGIKHNMxyz01 é\n\t😊|<"];
    const pick = (items) => items[Math.floor(rand() * items.length)];
    const prefixes = Array.from(
        new Set(
            COHERE_CONTROL_TOKENS.flatMap((token) =>
                Array.from({ length: token.length - 1 }, (_, len) =>
                    token.slice(0, len + 1),
                ),
            ),
        ),
    );
    const junk = [
        "",
        "a",
        "z",
        " ",
        "\n",
        "é",
        "😊",
        "|",
        "<",
        ">",
        "<|",
        "|>",
        "_",
        "hello ",
    ];

    const randomNoise = (maxLen) => {
        const len = Math.floor(rand() * maxLen);
        return Array.from({ length: len }, () => pick(alphabet)).join("");
    };
    const tokenish = () => {
        const parts = [];
        const count = 1 + Math.floor(rand() * 6);
        for (let i = 0; i < count; i += 1) {
            parts.push(
                pick([
                    pick(COHERE_CONTROL_TOKENS),
                    pick(prefixes),
                    pick(junk),
                    randomNoise(8),
                ]),
            );
        }
        return (
            parts.join("") + (rand() < 0.5 ? pick(prefixes) : randomNoise(4))
        );
    };

    const corpus = [];
    for (let i = 0; i < 300; i += 1) corpus.push(randomNoise(90));
    for (let i = 0; i < 300; i += 1) corpus.push(tokenish());
    for (let i = 0; i < 60; i += 1) {
        // structured adversarial shapes around token boundaries
        const reps = 1 + Math.floor(rand() * 4);
        const which = pick(COHERE_CONTROL_TOKENS);
        corpus.push(
            which.repeat(reps) +
                (rand() < 0.5 ? pick(prefixes) : randomNoise(3)) +
                (rand() < 0.3 ? which.repeat(reps) : ""),
        );
    }
    return corpus;
}

const NAMED_CASES = [
    ["no control tokens", "The quick brown fox jumps over the lazy dog."],
    ["no control tokens, unicode", "Réponse : ça marche 😊 — no tokens here."],
    ["full trailing token", "<|START_TEXT|>Hello, world!<|END_TEXT|>"],
    ["full trailing token, other token", "Some answer<|END_RESPONSE|>"],
    ["partial trailing prefix", "Hello<|END"],
    ["partial trailing prefix, long", "Hello<|END_TEXT|><|EN"],
    ["partial trailing prefix, one char", "x<"],
    ["partial trailing prefix, two chars", "y<|"],
    [
        "multiple tokens then partial",
        "<|START_TEXT|>Hi<|END_TEXT|><|END_TEXT|><|END",
    ],
    ["token with trailing garbage", "answer<|END_TEXT|> and more plain text"],
    ["token with trailing garbage char", "<|END_TEXT|>x"],
    ["full token exactly", "<|END_TEXT|>"],
    ["prefix overlapping full token", "<|E<|END_TEXT|>"],
    ["prefix before full token", "<|END<|END_TEXT|>"],
    ["double lt", "<<|END"],
    ["lt at very end", "trailing<"],
    ["empty string", ""],
    [
        "repo regression: literal mid tokens",
        "<|START_TEXT|>Print <|END_TEXT|> literally.<|END_TEXT|>",
    ],
    [
        "repo regression: response framing",
        "<|START_THINKING|><|END_THINKING|><|START_RESPONSE|>Hello<|END_RESPONSE|>",
    ],
    [
        "repo regression: thinking framing",
        "<|END_THINKING|><|START_TEXT|>Hello<|END_TEXT|>",
    ],
    ["unicode then partial prefix", "héllo😊<|END_T"],
    ["mixed tokens with partial tail", "abc<|END_TEXT|>def<|END_TEXT|>g<|EN"],
    ["proper prefix after token run", "<|END_RESPONSE|><|START"],
    ["response token partial prefix", "a<|START_RESP"],
];

async function main() {
    const cp = await import("node:child_process");
    const crypto = await import("node:crypto");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const url = await import("node:url");

    const sha256 = (buffer) =>
        crypto.createHash("sha256").update(buffer).digest("hex");

    const testDir = path.dirname(url.fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, "../../..");
    const pkgDir = path.join(repoRoot, "gen.pollinations.ai");
    // COHERE_AUDIT_MODULE overrides the module under test (e.g. to reproduce
    // the RED run against a pristine copy extracted with
    // `git show <commit>:gen.pollinations.ai/src/text/cohereCommandAPlus.ts`).
    const modulePath =
        process.env.COHERE_AUDIT_MODULE ??
        path.join(pkgDir, "src", "text", "cohereCommandAPlus.ts");
    const typesPath = path.join(pkgDir, "src", "text", "types.ts");
    const tsconfigPath = path.join(pkgDir, "tsconfig.json");

    /** Bundle the REAL module with esbuild, stubbing unresolvable imports. */
    function bundleRealModule() {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), "cohere-audit-"));
        // Byte-identical copy of the real module (hash-verified below) so the
        // unresolvable `eventsource-parser/stream` import can be stubbed from
        // a local node_modules directory. `import type { ChatCompletion } from
        // "./types.js"` is type-only (erased), but types.ts is copied too so
        // the relative specifier always resolves.
        const moduleCopy = path.join(work, "cohereCommandAPlus.ts");
        fs.writeFileSync(moduleCopy, fs.readFileSync(modulePath));
        fs.writeFileSync(
            path.join(work, "types.ts"),
            fs.readFileSync(typesPath),
        );

        const stubDir = path.join(work, "node_modules", "eventsource-parser");
        fs.mkdirSync(stubDir, { recursive: true });
        fs.writeFileSync(
            path.join(stubDir, "package.json"),
            JSON.stringify({
                name: "eventsource-parser",
                version: "0.0.0-audit-stub",
                type: "module",
                exports: { "./stream": "./stream.mjs" },
            }),
        );
        // Runtime shape only; sanitizeStream() is never exercised by this audit.
        fs.writeFileSync(
            path.join(stubDir, "stream.mjs"),
            "export class EventSourceParserStream extends TransformStream {}\n",
        );

        const sourceHash = sha256(fs.readFileSync(modulePath));
        const copyHash = sha256(fs.readFileSync(moduleCopy));
        if (sourceHash !== copyHash) {
            throw new Error("bundled copy is not byte-identical to the module");
        }

        const outfile = path.join(work, "bundle.mjs");
        const args = [
            moduleCopy,
            "--bundle",
            "--format=esm",
            "--platform=node",
            `--tsconfig=${tsconfigPath}`,
            `--outfile=${outfile}`,
        ];
        const esbuild = cp.spawnSync("esbuild", args, { encoding: "utf8" });
        if (esbuild.error || esbuild.status !== 0) {
            throw new Error(
                `esbuild failed: ${esbuild.error ?? esbuild.stderr ?? "unknown"}`,
            );
        }
        return {
            outfile,
            work,
            sourceHash,
            esbuildCommand: `esbuild ${args.join(" ")}`,
        };
    }

    console.log("cohereCommandAPlus possibleTrailingControlLength audit");
    console.log("module:", path.relative(repoRoot, modulePath));
    const { outfile, work, sourceHash, esbuildCommand } = bundleRealModule();
    console.log("bundled with:", esbuildCommand);
    console.log("sha256(module):", sourceHash);
    try {
        const { sanitizeCohereResponse } = await import(
            url.pathToFileURL(outfile).href
        );
        const moduleSanitize = makeModuleSanitize(sanitizeCohereResponse);
        const failures = [];

        // ---- 1. timing: degenerate completions ---------------------------
        // Shape A (the attack): a non-token byte, k whole tokens, then a
        // trailing non-token char. The leading "x" is required — push()'s
        // leading-token strip would otherwise eat the run before the helper
        // runs — and the trailing "x" forces the old helper's suffix scan to
        // visit every index (a partial control-token tail would let it
        // return early instead).
        // Shape B exercises the fixed right-to-left token-chop path (fast in
        // both implementations; asserted for wall-clock only).
        console.log(
            '\n---- timing: content = "x" + "<|END_TEXT|>".repeat(k) [+ "x"] ----',
        );
        // warm up the JIT with small inputs first
        moduleSanitize("x" + "<|END_TEXT|>".repeat(64) + "x");

        const shapeA = (k) => "x" + "<|END_TEXT|>".repeat(k) + "x";
        const shapeB = (k) => "x" + "<|END_TEXT|>".repeat(k);
        const times = {};
        for (const k of [5000, 20000]) {
            const content = shapeA(k);
            times[k] = measureMsPerCall(() => moduleSanitize(content));
        }
        const b20k = measureMsPerCall(() => moduleSanitize(shapeB(20000)));
        console.log(
            `  ${"shape".padEnd(9)}  ${"tokens".padStart(7)}  ${"chars".padStart(8)}    ms/call`,
        );
        for (const k of [5000, 20000]) {
            console.log(
                `  ${"A (+x)".padEnd(9)}  ${fmtInt(k).padStart(7)}  ${fmtInt(k * 12 + 2).padStart(8)}    ${fmtMs(times[k])}`,
            );
        }
        console.log(
            `  ${"B".padEnd(9)}  ${fmtInt(20000).padStart(7)}  ${fmtInt(20000 * 12 + 1).padStart(8)}    ${fmtMs(b20k)}`,
        );
        const ratio = times[20000] / times[5000];
        const ratioOk = ratio < 8;
        const wallOk = times[20000] < 2000;
        const wallBok = b20k < 2000;
        console.log(
            `  scaling ratio t(20k)/t(5k) = ${ratio.toFixed(2)}  (must be < 8; linear ≈ 4, quadratic ≈ 16)  ${ratioOk ? "PASS" : "FAIL"}`,
        );
        console.log(
            `  wall-clock 20k = ${fmtMs(times[20000])}  (must be < 2,000 ms)  ${wallOk ? "PASS" : "FAIL"}`,
        );
        console.log(
            `  wall-clock shape B 20k = ${fmtMs(b20k)}  (must be < 2,000 ms)  ${wallBok ? "PASS" : "FAIL"}`,
        );
        if (!ratioOk)
            failures.push("complexity ratio >= 8 (quadratic scaling)");
        if (!wallOk)
            failures.push("20k-token call exceeded the 2s wall-clock cap");
        if (!wallBok)
            failures.push("shape-B call exceeded the 2s wall-clock cap");

        // ---- 2. equivalence: oracle (old) vs module under test -------------
        console.log(
            "\n---- equivalence: oracle (original logic) vs module ----",
        );
        let checked = 0;
        const mismatches = [];
        const check = (input) => {
            const expected = oracleSanitizeContent(input);
            const actual = moduleSanitize(input);
            checked += 1;
            if (expected !== actual) {
                mismatches.push({ input, expected, actual });
            }
        };
        for (const [label, input] of NAMED_CASES) {
            check(input);
            const ok = oracleSanitizeContent(input) === moduleSanitize(input);
            console.log(
                `  ${ok ? "PASS" : "FAIL"}  ${label.padEnd(40)} -> ${JSON.stringify(moduleSanitize(input)).slice(0, 60)}`,
            );
        }
        const corpus = buildCorpus();
        for (const input of corpus) check(input);
        console.log(
            `  differential corpus: ${corpus.length}/${corpus.length} random inputs compared`,
        );

        // Exhaustive sweep over every short string on a token-flavored
        // alphabet (plus lengths 6 on a 5-char core alphabet) — the old
        // helper is cheap on these, so old-vs-new can be compared on all
        // of them directly.
        const sweepAlphabets = [
            { alphabet: [..."<|>_EDTSx"], maxLen: 5 }, // 9 chars: 74,897 strings
            { alphabet: [..."<|_Ex"], maxLen: 6 }, // 5 chars: 19,531 strings
        ];
        let swept = 0;
        for (const { alphabet, maxLen } of sweepAlphabets) {
            let remaining = [""];
            for (let len = 1; len <= maxLen; len += 1) {
                const next = [];
                for (const prefix of remaining) {
                    for (const ch of alphabet) next.push(prefix + ch);
                }
                for (const input of next) {
                    const expected = oracleSanitizeContent(input);
                    if (expected !== moduleSanitize(input)) {
                        mismatches.push({
                            input,
                            expected,
                            actual: moduleSanitize(input),
                        });
                    }
                    swept += 1;
                }
                remaining = next;
            }
        }
        console.log(
            `  exhaustive short-string sweep: ${swept} strings compared`,
        );
        checked += swept;
        console.log(
            `  equivalence: ${checked - mismatches.length}/${checked} byte-identical  ${mismatches.length ? "FAIL" : "PASS"}`,
        );
        for (const m of mismatches.slice(0, 5)) {
            console.log(
                `    mismatch input=${JSON.stringify(m.input)}\n      expected=${JSON.stringify(m.expected)}\n      actual  =${JSON.stringify(m.actual)}`,
            );
        }
        if (mismatches.length) {
            failures.push(
                `${mismatches.length} equivalence mismatches (old vs new)`,
            );
        }

        // ---- summary -------------------------------------------------------
        console.log("\n---- summary ----");
        if (failures.length) {
            for (const f of failures) console.log("FAIL:", f);
            console.log("RESULT: FAIL");
            return 1;
        }
        console.log("RESULT: PASS");
        return 0;
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

const inVitest =
    typeof process !== "undefined" &&
    process.env &&
    process.env.VITEST_WORKER_ID !== undefined;

if (inVitest) {
    // Under the repo's vitest (workers pool) node:child_process / esbuild are
    // unavailable; register a skipped placeholder so the suite stays green.
    // The real audit runs standalone: node <this file>.
    const { it } = await import("vitest");
    it.skip("standalone node audit — run `node gen.pollinations.ai/test/text/cohereCommandAPlus-quadratic.test.mjs`", () => {});
} else {
    const pathMod = await import("node:path");
    const urlMod = await import("node:url");
    const self = urlMod.fileURLToPath(import.meta.url);
    const isDirectRun =
        typeof process !== "undefined" &&
        process.argv &&
        process.argv[1] &&
        pathMod.resolve(process.argv[1]) === self;

    if (isDirectRun) {
        main().then(
            (code) => {
                process.exitCode = code ?? 0;
            },
            (error) => {
                console.error(error);
                process.exitCode = 1;
            },
        );
    }
}

export { main as runCohereQuadraticAudit };
