import { describe, expect, it } from "vitest";
import { itemLink } from "../news-index.ts";

describe("itemLink href allowlist", () => {
    it("drops javascript: URI links and keeps text verbatim", () => {
        const poison =
            "New SDK release [Docs](javascript:throw/onerror=alert/+document.cookie) shipped today.";
        const result = itemLink(poison);
        expect(result.link).toBeUndefined();
        expect(result.text).toBe(poison);
    });

    it("drops data: and vbscript: URIs", () => {
        for (const href of [
            "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
            "vbscript:msgbox(1)",
        ]) {
            const result = itemLink(`Title [x](${href}) more.`);
            expect(result.link).toBeUndefined();
        }
    });

    it("drops protocol-relative //evil.com URLs", () => {
        const result = itemLink("Title [x](//evil.com/steal) more.");
        expect(result.link).toBeUndefined();
    });

    it("preserves http/https hrefs (closing-cta form)", () => {
        const result = itemLink(
            "We shipped the CLI. [Explore the SDK](https://pollinations.ai/docs) today.",
        );
        expect(result.link?.href).toBe("https://pollinations.ai/docs");
        expect(result.link?.label).toBe("Explore the SDK");
    });

    it("preserves same-origin relative paths", () => {
        const result = itemLink("Keys page moved [see keys](/keys) now.");
        expect(result.link?.href).toBe("/keys");
    });

    it("drops uppercase JAVASCRIPT: URIs", () => {
        const result = itemLink("t [x](JAVASCRIPT:alert(1)) more.");
        expect(result.link).toBeUndefined();
    });
});
