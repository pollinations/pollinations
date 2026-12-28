import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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

/** Every module specifier reachable from a built entry, following its chunks. */
function reachableImports(entry) {
    const external = new Set();
    const seen = new Set();
    const queue = [new URL(entry, import.meta.url)];
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file.href)) continue;
        seen.add(file.href);
        const source = readFileSync(file, "utf8");
        const imports = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;
        for (const [, specifier] of source.matchAll(imports)) {
            if (specifier.startsWith(".")) queue.push(new URL(specifier, file));
            else external.add(specifier);
        }
    }
    return { external: [...external].sort(), files: [...seen] };
}

test("the built hooks entries load no components, Ark UI or react-markdown", () => {
    const hooks = reachableImports("../dist/hooks/index.js");
    assert.deepEqual(hooks.external, ["react"]);

    const sdk = reachableImports("../dist/hooks/sdk.js");
    assert.deepEqual(sdk.external, ["@pollinations/sdk/react", "react"]);

    // Components compile to JSX; hooks never do.
    for (const file of [...hooks.files, ...sdk.files]) {
        const source = readFileSync(new URL(file), "utf8");
        assert.doesNotMatch(source, /\bjsxs?\(/, file);
    }
});

test("the hooks entry and the components share one color mode store", async () => {
    const root = await import("@pollinations/ui");
    const hooks = await import("@pollinations/ui/hooks");
    assert.equal(root.useColorMode, hooks.useColorMode);
    assert.equal(root.setColorMode, hooks.setColorMode);
});
