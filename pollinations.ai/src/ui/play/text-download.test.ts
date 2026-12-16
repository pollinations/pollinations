import { describe, expect, it } from "vitest";
import { textDownloadHref } from "./text-download";

const PREFIX = "data:text/plain;charset=utf-8,";

function decode(href: string): string {
    expect(href.startsWith(PREFIX)).toBe(true);
    return decodeURIComponent(href.slice(PREFIX.length));
}

describe("textDownloadHref", () => {
    it("round-trips valid Unicode text", () => {
        const text = "Héllo 🌍 日本語\nsecond line & more?";
        expect(decode(textDownloadHref(text))).toBe(text);
    });

    it("replaces unpaired UTF-16 surrogates without throwing", () => {
        const text = `before ${"\ud800"} middle ${"\udfff"} after 🌍`;
        expect(textDownloadHref(text)).not.toBe("");
        expect(decode(textDownloadHref(text))).toBe(
            `before ${"\ufffd"} middle ${"\ufffd"} after 🌍`,
        );
    });
});
