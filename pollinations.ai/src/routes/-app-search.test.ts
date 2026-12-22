import { parseSearchWith, stringifySearchWith } from "@tanstack/react-router";
import { expect, test } from "vitest";
import type { DirectoryApp } from "../data/publicStats";
import { platformOptions, validateAppSearch } from "./-app-search";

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

test("reads Pollinations Pay as on or off", () => {
    expect(validateAppSearch({ pollen: true }).pollen).toBe(true);
    expect(validateAppSearch({ pollen: "true" }).pollen).toBe(true);
    expect(validateAppSearch({ pollen: false }).pollen).toBeUndefined();
});

test("keeps any platform, since the apps decide which exist", () => {
    expect(validateAppSearch({ platform: "web, Bot,web," }).platform).toBe(
        "web,bot",
    );
    expect(validateAppSearch({ platform: "," }).platform).toBeUndefined();
});

const app = (platform: string, category: string, name = "app") =>
    ({ name, platform, category }) as DirectoryApp;
const choices = (...args: Parameters<typeof platformOptions>) =>
    platformOptions(...args).map(({ label, disabled }) =>
        disabled ? `(${label})` : label,
    );

test("offers the category's platforms, greyed out when other filters exclude them", () => {
    const apps = [
        app("ios", "image", "fox"),
        app("web", "image", "owl"),
        app("web, ios, web", "image", "owl"),
        app("web", "image", "owl"),
        app("bot", "games", "fox"),
    ];
    expect(choices(apps, {})).toEqual(["Web", "iOS", "Bot"]);
    expect(choices(apps, { category: "image" })).toEqual(["Web", "iOS"]);
    expect(choices(apps, { category: "games", q: "owl" })).toEqual(["(Bot)"]);
    // A chosen platform stays, so it can be removed.
    expect(choices(apps, { category: "image", platform: "bot" })).toEqual([
        "Web",
        "iOS",
        "Bot",
    ]);
    expect(choices([], {})).toEqual([]);
});

test.each(["__proto__", "constructor"])(
    "treats ?platform=%s like any unknown platform",
    (platform) => {
        const search = validateAppSearch({ platform });
        expect(platformOptions([app("web", "image")], search)).toContainEqual({
            value: platform,
            label: platform.charAt(0).toUpperCase() + platform.slice(1),
            disabled: false,
        });
    },
);
