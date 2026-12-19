import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Chip, Surface } from "@pollinations/ui";
import { AuthInfoCard } from "@pollinations/ui/auth";
import { useColorMode, useFileDrop } from "@pollinations/ui/hooks";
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

const dist = fileURLToPath(new URL("../dist", import.meta.url));

/** Every module the built entry reaches, by following its relative imports. */
function reachedModules(entry) {
    const seen = new Set();
    const visit = (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const source = readFileSync(join(dist, file), "utf8");
        for (const match of source.matchAll(/from\s*"(\.{1,2}\/[^"]+)"/g))
            visit(normalize(join(dirname(file), match[1])));
    };
    visit(entry);
    return seen;
}

test("the hooks entries load no components, Ark UI or react-markdown", async () => {
    assert.equal(typeof useColorMode, "function");
    assert.equal(typeof useFileDrop, "function");
    const banned = [
        "@ark-ui/",
        "react-markdown",
        "remark-gfm",
        "rehype-slug",
        "react-dom",
        "/compositions/",
        "react/jsx-runtime",
    ];
    for (const file of reachedModules("hooks/index.js")) {
        const source = readFileSync(join(dist, file), "utf8");
        for (const dependency of [...banned, "@pollinations/sdk"])
            assert.ok(
                !source.includes(dependency),
                `${file} reaches ${dependency}`,
            );
    }
    // The optional-SDK entry may use the SDK, but still no components.
    for (const file of reachedModules("hooks/sdk.js")) {
        const source = readFileSync(join(dist, file), "utf8");
        for (const dependency of banned)
            assert.ok(
                !source.includes(dependency),
                `${file} reaches ${dependency}`,
            );
    }
});
