import { z } from "zod";

// A blank pattern would match nothing, or everything
const pattern = z.string().trim().min(1);

// The rules are private: the IMAGE_PROMPT_RULES secret, as JSON. A prompt is
// refused when it matches both groups.
const RulesSchema = z.object({
    groups: z
        .array(
            z.object({
                // Regex of whole words, read from the normalized prompt
                words: pattern,
                // Regex read with digits and punctuation kept
                text: pattern,
            }),
        )
        .length(2),
    // Regex of whole phrases dropped before the words are read
    ignore: pattern,
});

const wholeWords = (source: string, flags = "u") =>
    new RegExp(`(?<!\\p{L})(?:${source})(?!\\p{L})`, flags);

/** Throws when the rules are missing or invalid */
function compile(json: string) {
    const { groups, ignore } = RulesSchema.parse(JSON.parse(json));
    return {
        groups: groups.map(({ words, text }) => ({
            words: wholeWords(words),
            text: new RegExp(text, "u"),
            // For text that lost its spaces
            anywhere: new RegExp(
                `(?:${words})|(?:${text})`.replaceAll(" ", " ?"),
                "u",
            ),
        })),
        ignore: wholeWords(ignore, "gu"),
    };
}

// One compile per isolate: a new secret starts new isolates
let compiled: { json: string; rules: ReturnType<typeof compile> } | undefined;
function rulesOf(json: string) {
    if (compiled?.json !== json) compiled = { json, rules: compile(json) };
    return compiled.rules;
}

const LETTERS: Record<string, string> = {
    0: "o",
    1: "i",
    3: "e",
    4: "a",
    5: "s",
    7: "t",
    "@": "a",
    $: "s",
};

const unique = (texts: string[]) => [...new Set(texts)];

/**
 * The prompt with its control and invisible characters dropped, and read as
 * spaces: either can join or split words. They go before NFKC, which joins
 * each accent to its letter.
 */
const readings = (prompt: string) =>
    unique(
        ["", " "].flatMap((control) =>
            ["", " "].map((invisible) =>
                prompt
                    .replace(/\p{Cc}/gu, control)
                    .replace(
                        /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,
                        invisible,
                    ),
            ),
        ),
    ).map((text) => text.normalize("NFKC").toLowerCase());

const GAPS = /[^\p{L}\p{M}]+/gu;
// Letters spelled out one by one: with one separator, which keeps the words
// of "t r e e   h o u s e" apart, or with any
const SPELLED_WORD =
    /(?<!\p{L})\p{L}([^\p{L}\p{M}]+)\p{L}(?:\1\p{L}(?!\p{L}))+/gu;
const SPELLED_RUN = /(?<!\p{L})\p{L}(?:[^\p{L}\p{M}]+\p{L}(?!\p{L}))+/gu;

/** "t r e e" as "tree", and "a t r e e" as "atree tree" */
const join = (spelled: string) => {
    const letters = spelled.replace(GAPS, "");
    return letters.startsWith("a") ? `${letters} ${letters.slice(1)}` : letters;
};

/**
 * Whether the rules allow the prompt. Throws when they are missing or invalid,
 * so that a broken configuration never lets prompts through unchecked.
 */
export function validatePrompt(prompt: string, json: string) {
    const { groups, ignore } = rulesOf(json);
    const texts = readings(prompt);
    // Digits read twice: dropped ("tree2"), and as letters ("tr33")
    const lettered = unique(
        texts.flatMap((text) => [
            text,
            text.replace(/[013457@$]/g, (char) => LETTERS[char]),
        ]),
    );
    const words = lettered
        .flatMap((text) => [
            text.replace(SPELLED_WORD, join),
            text.replace(SPELLED_RUN, join),
        ])
        .join(" ")
        .replace(GAPS, " ")
        .replace(ignore, " ");
    if (
        groups.every(
            (group) =>
                group.words.test(words) ||
                texts.some((text) => group.text.test(text)),
        )
    )
        return false;
    // A whole phrase spelled out evenly has no word boundaries left, nor has
    // one whose words only hidden characters kept apart
    const phrases = lettered
        .flatMap((text) => text.match(SPELLED_RUN) ?? [])
        .map((run) => run.replace(GAPS, ""));
    if (texts.length > 1) phrases.push(...texts[0].split(GAPS));
    return !phrases.some((phrase) =>
        groups.every((group) => group.anywhere.test(phrase)),
    );
}
