import { parseSearchWith, stringifySearchWith } from "@tanstack/react-router";
import { expect, test } from "vitest";
import { parseAppFilter, validateAppSearch } from "./-app-search";

test("preserves query whitespace through successive search URL updates", () => {
    const parse = parseSearchWith(JSON.parse);
    const stringify = stringifySearchWith(JSON.stringify);
    let q = "";
    for (const character of " hello world ") {
        const next = q + character;
        const search = validateAppSearch(parse(stringify({ q: next })));
        expect(search.q).toBe(next);
        q = search.q ?? "";
    }
});

test("clears an empty query and ignores non-string queries", () => {
    for (const q of [undefined, "", 42, ["hello"]]) {
        expect(validateAppSearch({ q }).q).toBeUndefined();
    }
});

test("recognizes pasted platform labels that contain spaces", () => {
    expect(parseAppFilter("platform:Browser extension")).toEqual({
        key: "platform",
        query: "",
        value: "Browser extension",
    });
    expect(parseAppFilter("   notes  PLATFORM:BROWSER EXTENSION  ")).toEqual({
        key: "platform",
        query: "notes",
        value: "BROWSER EXTENSION",
    });
});

test("keeps regular search text and single-token filter input working", () => {
    expect(parseAppFilter("notes for desktop apps")).toBeUndefined();
    expect(parseAppFilter("notes platform:unlisted option")).toBeUndefined();
    expect(parseAppFilter("notes platform:")).toEqual({
        key: "platform",
        query: "notes",
        value: "",
    });
    expect(parseAppFilter("notes pollinations-pay:yes")).toEqual({
        key: "pollinations-pay",
        query: "notes",
        value: "yes",
    });
});

test("uses the final filter token without consuming the preceding query", () => {
    expect(
        parseAppFilter("pay pollinations-pay:no\tPLATFORM:Browser extension"),
    ).toEqual({
        key: "platform",
        query: "pay pollinations-pay:no",
        value: "Browser extension",
    });
    expect(
        parseAppFilter("notes about a platform:web preview"),
    ).toBeUndefined();
    expect(parseAppFilter("notes not-platform:web")).toBeUndefined();
});

test("preserves token boundaries for pasted tabs and line breaks", () => {
    expect(parseAppFilter("notes\nplatform:web")).toEqual({
        key: "platform",
        query: "notes",
        value: "web",
    });
    expect(parseAppFilter("notes\nother notes platform:web")).toBeUndefined();
});
