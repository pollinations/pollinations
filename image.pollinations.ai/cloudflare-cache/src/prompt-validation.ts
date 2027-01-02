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
                // Regex read with digits and punctuation kept, and spelled-out
                // letters as capitals (see SPELLED)
                text: pattern,
            }),
        )
        .length(2),
    // Regex of whole phrases dropped before the words are read
    ignore: pattern,
});

// Spelled-out letters ("t r e e") are read as capitals ("TREE"), and the rest
// as lower case. Where a word starts and ends among them is unknown, so there a
// word matches anywhere and its spaces are optional.
const SPELLED = "(?-i:\\p{Lu})";
const TYPED = "(?-i:[\\p{Ll}\\p{Lo}\\p{Lm}])";
const wordsOf = (source: string) =>
    new RegExp(
        `(?<!${TYPED})(?:${source.replaceAll(
            " ",
            `(?: |(?<=${SPELLED})(?=${SPELLED}))`,
        )})(?!${TYPED})`,
        "iu",
    );

/** Throws when the rules are missing or invalid */
function compile(json: string) {
    const { groups, ignore } = RulesSchema.parse(JSON.parse(json));
    return {
        groups: groups.map(({ words, text }) => ({
            words: wordsOf(words),
            text: new RegExp(text, "iu"),
        })),
        ignore: new RegExp(`(?<!\\p{L})(?:${ignore})(?!\\p{L})`, "giu"),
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
// Letters spelled out one by one, with anything between them or with digits
// kept, as in "7 m e t e r s"
const SPELLED_OUT = /(?<!\p{L})\p{L}(?:[^\p{L}\p{M}]+\p{L}(?!\p{L}))+/gu;
const SPELLED_TEXT = /(?<!\p{L})\p{L}(?:[^\p{L}\p{M}\p{N}]+\p{L}(?!\p{L}))+/gu;
// Words that hidden characters, other than line breaks and tabs, run through
const HIDDEN_WORD =
    /[^\p{L}\p{M}\p{N}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]|[\t-\r]/u;
const HIDDEN_INSIDE =
    /[\p{L}\p{N}][\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+[\p{L}\p{M}\p{N}]/u;

const join = (spelled: string) => spelled.replace(GAPS, "").toUpperCase();

/** Each text, and with its digits read as letters ("tr33") */
const lettered = (texts: string[]) =>
    unique(
        texts.flatMap((text) => [
            text,
            text.replace(/[013457@$]/g, (char) => LETTERS[char]),
        ]),
    );

/**
 * Whether the rules allow the prompt. Throws when they are missing or invalid,
 * so that a broken configuration never lets prompts through unchecked.
 */
export function validatePrompt(prompt: string, json: string) {
    const { groups, ignore } = rulesOf(json);
    const texts = readings(prompt);
    const hidden = prompt
        .split(HIDDEN_WORD)
        .filter((word) => HIDDEN_INSIDE.test(word))
        .map((word) => readings(word)[0]);
    const words = [
        ...lettered(texts).map((text) => text.replace(SPELLED_OUT, join)),
        // Dropping the hidden characters may have joined two words
        ...lettered(hidden).map(join),
    ]
        .join(" ")
        .replace(GAPS, " ")
        .replace(ignore, " ");
    const typed = unique(
        texts.flatMap((text) => [text, text.replace(SPELLED_TEXT, join)]),
    );
    return !groups.every(
        (group) =>
            group.words.test(words) ||
            typed.some((text) => group.text.test(text)),
    );
}
