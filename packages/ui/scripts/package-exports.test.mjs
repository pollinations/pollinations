import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Chip, Surface } from "@pollinations/ui";
import { AuthInfoCard } from "@pollinations/ui/auth";
import {
    setColorMode,
    useColorMode,
    useCopyToClipboard,
    useHideOnScroll,
    useOnline,
    useScrollLock,
} from "@pollinations/ui/hooks";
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

test("the built hooks entry exports hooks and loads no components", () => {
    for (const hook of [
        useColorMode,
        setColorMode,
        useOnline,
        useScrollLock,
        useCopyToClipboard,
        useHideOnScroll,
    ]) {
        assert.equal(typeof hook, "function", `${hook.name} is exported`);
    }

    // Walk every chunk the hooks entry reaches through relative imports and
    // prove none of them pulls in components (react-dom), Ark UI, the
    // markdown stack or the SDK.
    const entry = fileURLToPath(
        new URL("../dist/hooks/index.js", import.meta.url),
    );
    const forbidden =
        /^(@ark-ui\/|react-dom(\/|$)|react-markdown$|remark|rehype|@pollinations\/sdk)/;
    const visited = new Set();
    const queue = [entry];
    while (queue.length > 0) {
        const file = queue.pop();
        if (visited.has(file)) continue;
        visited.add(file);
        const source = readFileSync(file, "utf8");
        const specifiers = source.matchAll(
            /(?:from\s*|import\s*\(?\s*)["']([^"']+)["']/g,
        );
        for (const [, specifier] of specifiers) {
            if (specifier.startsWith(".")) {
                queue.push(resolve(dirname(file), specifier));
            } else {
                assert.doesNotMatch(
                    specifier,
                    forbidden,
                    `${file} imports forbidden ${specifier}`,
                );
            }
        }
    }
    assert.ok(visited.size >= 1, "hooks entry chunk was walked");
});

test("the built Markdown entry renders with its ESM dependencies", () => {
    const html = renderToStaticMarkup(
        createElement(Markdown, null, "**Hello** [docs](https://example.test)"),
    );
    assert.match(html, /<strong[^>]*>Hello<\/strong>/);
    assert.match(html, /href="https:\/\/example\.test"/);
});
