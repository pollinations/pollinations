import { z } from "zod";

// The rules are private: the IMAGE_PROMPT_RULES secret, as JSON. A prompt is
// refused when it matches every group.
const RulesSchema = z.object({
    groups: z
        .array(
            z.object({
                // Regex of whole words, read from the normalized prompt
                words: z.string().min(1),
                // Regex read with digits and punctuation kept
                text: z.string().min(1),
            }),
        )
        .min(2),
    // Regex of whole phrases dropped before the words are read
    ignore: z.string().min(1),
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

/** Words separated by single spaces, spelled-out ones ("t r e e") joined */
const plain = (text: string) =>
    text
        .replace(/[^\p{L}\p{M}]+/gu, " ")
        .replace(/(?<!\p{L})\p{L}(?: \p{L}(?!\p{L}))+/gu, (letters) =>
            letters.replaceAll(" ", ""),
        );

/**
 * Whether the rules allow the prompt. Throws when they are missing or invalid,
 * so that a broken configuration never lets prompts through unchecked.
 */
export function validatePrompt(prompt: string, json: string) {
    const { groups, ignore } = rulesOf(json);
    // Generation drops control characters, which can join or split words.
    // Invisible ones go too, before NFKC joins each accent to its letter.
    const texts = [prompt, prompt.replace(/\p{Cc}/gu, "")].map((text) =>
        text
            .replace(/\p{Cf}/gu, "")
            .normalize("NFKC")
            .toLowerCase(),
    );
    // Digits read twice: dropped ("tree2"), and as letters ("tr33")
    const words = texts
        .flatMap((text) => [
            plain(text),
            plain(text.replace(/[013457@$]/g, (char) => LETTERS[char])),
        ])
        .join(" ")
        .replace(ignore, " ");
    return !groups.every(
        (group) =>
            group.words.test(words) ||
            texts.some((text) => group.text.test(text)),
    );
}
