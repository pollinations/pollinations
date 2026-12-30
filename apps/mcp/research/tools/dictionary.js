import { z } from "zod";

// The Free Dictionary API (dictionaryapi.dev) serves English entries sourced
// from Wiktionary under CC BY-SA; it needs no key.
const API_ROOT = "https://api.dictionaryapi.dev/api/v2/entries/en";
const WORD_PATTERN = /^[A-Za-z][A-Za-z' -]{0,79}$/;

function list(values, limit) {
    return Array.isArray(values)
        ? values
              .filter((value) => typeof value === "string" && value.trim())
              .slice(0, limit)
        : [];
}

function audioUrl(phonetics) {
    const audio = Array.isArray(phonetics)
        ? phonetics.find(
              (entry) =>
                  typeof entry?.audio === "string" && entry.audio.length > 0,
          )?.audio
        : null;
    if (!audio) return null;
    if (audio.startsWith("//")) return `https:${audio}`;
    return audio.replace(/^http:/, "https:");
}

export const dictionaryTools = [
    [
        "dictionary_lookup",
        "Look up an English word in the Free Dictionary API (dictionaryapi.dev, definitions sourced from Wiktionary under CC BY-SA). Returns phonetics, an audio pronunciation URL, parts of speech, definitions with examples, and synonyms and antonyms.",
        {
            word: z
                .string()
                .trim()
                .min(1)
                .max(80)
                .describe("English word or short phrase, such as serendipity"),
        },
        async ({ word }, fetchJson) => {
            const query = word.trim();
            if (!WORD_PATTERN.test(query))
                throw new Error(
                    `"${query}" is not a valid English word or phrase.`,
                );
            let data;
            try {
                data = await fetchJson(
                    `${API_ROOT}/${encodeURIComponent(query)}`,
                );
            } catch (error) {
                if (/HTTP 404/.test(error.message))
                    throw new Error(
                        `No English dictionary entry for "${query}".`,
                    );
                throw error;
            }
            if (!Array.isArray(data) || data.length === 0)
                throw new Error(`No English dictionary entry for "${query}".`);
            const entries = data.slice(0, 3).map((entry) => ({
                word: entry.word ?? query,
                phonetic:
                    entry.phonetic ??
                    entry.phonetics?.find(
                        (item) => typeof item?.text === "string",
                    )?.text ??
                    null,
                audio: audioUrl(entry.phonetics),
                meanings: (Array.isArray(entry.meanings) ? entry.meanings : [])
                    .slice(0, 5)
                    .map((meaning) => ({
                        partOfSpeech: meaning.partOfSpeech ?? null,
                        definitions: (Array.isArray(meaning.definitions)
                            ? meaning.definitions
                            : []
                        )
                            .slice(0, 6)
                            .map((definition) => ({
                                definition: definition.definition ?? "",
                                example: definition.example ?? null,
                            })),
                        synonyms: list(meaning.synonyms, 10),
                        antonyms: list(meaning.antonyms, 10),
                    })),
                sourceUrls: list(entry.sourceUrls, 5),
            }));
            return { query, entries };
        },
    ],
];
