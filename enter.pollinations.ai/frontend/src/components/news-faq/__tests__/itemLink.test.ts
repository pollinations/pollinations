// RED→GREEN regression test for issue 263: news itemLink href allowlist.
// Run: node --test (after esbuild bundle) — verifies a javascript: URI in a
// merged-PR title can never become the <InlineLink href> on the auth origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { itemLink } from "../news-index.ts";

test("javascript: URI link is dropped, text kept verbatim", () => {
    const poison =
        "New SDK release [Docs](javascript:throw/onerror=alert/+document.cookie) shipped today.";
    const result = itemLink(poison);
    assert.equal(result.link, undefined);
    assert.equal(result.text, poison);
});

test("data: and vbscript: URIs are dropped too", () => {
    for (const href of [
        "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
        "vbscript:msgbox(1)",
    ]) {
        const result = itemLink(`Title [x](${href}) more.`);
        assert.equal(result.link, undefined);
    }
});

test("protocol-relative //evil.com is dropped", () => {
    const result = itemLink("Title [x](//evil.com/steal) more.");
    assert.equal(result.link, undefined);
});

test("http/https hrefs pass through unchanged (closing-cta form)", () => {
    const result = itemLink(
        "We shipped the CLI. [Explore the SDK](https://pollinations.ai/docs) today.",
    );
    assert.equal(result.link?.href, "https://pollinations.ai/docs");
    assert.equal(result.link?.label, "Explore the SDK");
});

test("same-origin relative /docs passes", () => {
    const result = itemLink("Keys page moved [see keys](/keys) now.");
    assert.equal(result.link?.href, "/keys");
});

test("uppercase JAVASCRIPT: is still dropped (regex is case-insensitive)", () => {
    const result = itemLink("t [x](JAVASCRIPT:alert(1)) more.");
    assert.equal(result.link, undefined);
});
