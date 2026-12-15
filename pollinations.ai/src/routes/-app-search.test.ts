import { parseSearchWith, stringifySearchWith } from "@tanstack/react-router";
import { expect, test } from "vitest";
import { parseAppFilterInput, validateAppSearch } from "./-app-search";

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

test("parses a pasted multiword platform filter from the end of the search", () => {
    expect(parseAppFilterInput("platform:Browser extension")).toEqual({
        query: "",
        key: "platform",
        platform: "browser-ext",
    });
    expect(parseAppFilterInput("notes platform:Browser extension")).toEqual({
        query: "notes",
        key: "platform",
        platform: "browser-ext",
    });
    expect(parseAppFilterInput("notes platform:web")).toEqual({
        query: "notes",
        key: "platform",
        platform: "web",
    });
});

test("parses a complete pollinations-pay filter after earlier search terms", () => {
    expect(parseAppFilterInput("notes pollinations-pay:yes")).toEqual({
        query: "notes",
        key: "pollinations-pay",
        pollenPay: true,
    });
    expect(parseAppFilterInput("pollinations-pay:no")).toEqual({
        query: "",
        key: "pollinations-pay",
        pollenPay: false,
    });
});

test("keeps prose, unknown values, and partial filter input as plain search", () => {
    for (const input of [
        "notes about platform:Browser extension updated",
        "platform:not a platform",
        "notes platform:Br",
        "platform:",
        "pollinations-pay:maybe",
        "notplatform:web",
    ]) {
        expect(parseAppFilterInput(input)).toBeNull();
    }
});
