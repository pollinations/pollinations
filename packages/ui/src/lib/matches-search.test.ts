import { expect, it } from "vitest";
import { matchesSearch } from "./matches-search.ts";

it.each([
    ["", true],
    ["  ", true],
    ["discord bot", true],
    ["BOT discord ", true],
    ["bot ada", true],
    ["bot slack", false],
    // Words never match across two fields.
    ["botada", false],
])("matches every word in any order: %j", (query, expected) => {
    expect(matchesSearch(query, ["Discord Bot", null, undefined, "ada"])).toBe(
        expected,
    );
});
