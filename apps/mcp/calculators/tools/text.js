import { z } from "zod";

export const textTools = [
    [
        "text_slugify",
        "Turn text into a lowercase URL slug. Strips diacritics with NFKD, keeps Unicode letters and numbers, replaces every run of other characters with a hyphen, and trims hyphens. Use maxLength to bound the result; it fails if nothing remains.",
        {
            text: z
                .string()
                .max(200000)
                .describe("Text to turn into a URL slug"),
            maxLength: z
                .number()
                .int()
                .min(1)
                .max(200)
                .default(80)
                .describe("Maximum slug length in characters"),
        },
        ({ text, maxLength }) => {
            const slug = text
                .normalize("NFKD")
                .toLowerCase()
                .replace(/[\u0300-\u036f]/g, "")
                .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, maxLength)
                .replace(/-+$/g, "");
            if (slug === "") throw new Error("text has no letters or numbers.");
            return { slug, length: [...slug].length };
        },
    ],
    [
        "text_stats",
        "Count characters, characters without whitespace, words, lines and sentences. Counts Unicode code points, not UTF-16 units. Word and sentence splitting is a simple heuristic, not a language-aware tokenizer.",
        {
            text: z
                .string()
                .max(200000)
                .describe(
                    "Text to measure, at most 200,000 characters. An empty string is allowed.",
                ),
        },
        async ({ text }) => {
            const characters = [...text].length;
            // JavaScript \s excludes Unicode NEXT LINE even though it is whitespace.
            const charactersNoWhitespace = [...text.replace(/[\s\u0085]/g, "")]
                .length;
            const words = text.match(/[^\s\u0085]+/g)?.length ?? 0;
            // UTS #18 line boundaries; match CRLF as a single break.
            const lines =
                text === ""
                    ? 0
                    : text.split(/\r\n|[\r\n\u0085\u2028\u2029]/).length;
            const sentences = text
                .split(/[.!?。！？]+/)
                .filter((part) => /[^\s\u0085]/.test(part)).length;
            return {
                characters,
                charactersNoWhitespace,
                words,
                lines,
                sentences,
            };
        },
    ],
];
