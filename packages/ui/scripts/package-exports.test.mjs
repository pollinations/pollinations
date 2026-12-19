import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Chip, Surface } from "@pollinations/ui";
import { AuthInfoCard } from "@pollinations/ui/auth";
import { Markdown } from "@pollinations/ui/markdown";
import { PaidChip } from "@pollinations/ui/wallet";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";

test("built subpaths reuse the root components", async () => {
    const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    let renderer;
    try {
        await act(async () => {
            renderer = create(
                createElement(
                    AuthInfoCard,
                    null,
                    createElement(PaidChip, null, "Paid"),
                ),
            );
        });
        assert.equal(renderer.root.findByType(Surface).type, Surface);
        assert.equal(renderer.root.findByType(Chip).type, Chip);
    } finally {
        await act(async () => renderer?.unmount());
        globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    }
});

test("the built Markdown entry renders with its ESM dependencies", () => {
    const html = renderToStaticMarkup(
        createElement(Markdown, null, "**Hello** [docs](https://example.test)"),
    );
    assert.match(html, /<strong[^>]*>Hello<\/strong>/);
    assert.match(html, /href="https:\/\/example\.test"/);
});

// The hooks entries must stay loadable without any component, Ark UI or
// react-markdown — apps should be able to take the logic alone. Walk the
// import graph of the built entries: every reachable chunk's sourcemap lists
// its original modules, so a component in the graph shows up here.
const dist = fileURLToPath(new URL("../dist", import.meta.url));

const COMPONENT_SOURCES = /src[/\\](compositions|primitives|modules)[/\\]/;
const BANNED_SPECIFIERS = ["@ark-ui/react", "react-markdown", "react-dom"];

function hooksGraph(entryFile) {
    const sources = new Set();
    const bare = new Set();
    const seen = new Set();
    const queue = [join(dist, entryFile)];
    while (queue.length > 0) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        seen.add(file);
        const code = readFileSync(file, "utf8");
        for (const match of code.matchAll(
            /(?:from|import)\s*\(?\s*["']([^"']+)["']/g,
        )) {
            const specifier = match[1];
            if (!specifier.startsWith(".")) {
                bare.add(specifier);
                continue;
            }
            queue.push(join(dirname(file), specifier));
        }
        try {
            const map = JSON.parse(readFileSync(`${file}.map`, "utf8"));
            for (const source of map.sources ?? []) sources.add(source);
        } catch {
            // No map for this file; its own code was already scanned.
        }
    }
    return { sources, bare, files: seen };
}

for (const [entry, allowSdk] of [
    ["hooks/index.js", false],
    ["hooks/sdk.js", true],
]) {
    test(`the built ${entry} entry loads no components, Ark UI or react-markdown`, () => {
        const { sources, bare, files } = hooksGraph(entry);
        for (const source of sources) {
            assert.ok(
                !COMPONENT_SOURCES.test(source),
                `${entry} reaches component source ${source}`,
            );
        }
        for (const specifier of bare) {
            assert.ok(
                !BANNED_SPECIFIERS.some((banned) =>
                    specifier.startsWith(banned),
                ),
                `${entry} imports banned specifier ${specifier}`,
            );
            if (!allowSdk) {
                assert.ok(
                    !specifier.startsWith("@pollinations/sdk"),
                    `${entry} imports the optional SDK: ${specifier}`,
                );
            }
        }
        // Sanity: the graph actually resolved the entry and its chunks.
        assert.ok(files.size > 0);
    });
}
