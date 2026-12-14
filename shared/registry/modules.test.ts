import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const categories = [
    "text",
    "image",
    "audio",
    "embeddings",
    "model3d",
    "realtime",
];

const listedFiles = (category: string, kind: string) =>
    readdirSync(new URL(`./${category}/${kind}/`, import.meta.url))
        .filter((file) => file.endsWith(".ts"))
        .sort();

describe("generated module manifests", () => {
    it.each(categories)("%s lists every model and route file", (category) => {
        const manifest = readFileSync(
            new URL(`./${category}/modules.ts`, import.meta.url),
            "utf8",
        );
        for (const kind of ["models", "routes"]) {
            const expected = listedFiles(category, kind).map(
                (file) => `"./${kind}/${file}"`,
            );
            const listed = [
                ...manifest.matchAll(
                    new RegExp(`^\\s+"(\\./${kind}/[^"]+)":`, "gm"),
                ),
            ]
                .map((match) => match[1])
                .map((spec) => `"${spec}"`);
            expect(listed).toEqual(expected);
        }
    });
});
