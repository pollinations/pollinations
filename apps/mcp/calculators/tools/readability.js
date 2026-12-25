import { z } from "zod";

// Readability and reading-time estimates for English prose. Syllable counts
// use the standard vowel-group heuristic, so scores are estimates, not exact
// linguistic analysis. Non-English text will produce unreliable scores.

function wordsOf(text) {
    return text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) ?? [];
}

function syllablesIn(word) {
    const letters = word.toLowerCase().replace(/[^a-z]/g, "");
    if (!letters) return 0;
    if (letters.length <= 3) return 1;
    // Drop a silent trailing "e" (but keep "-le" after a consonant, e.g. "table").
    const stem = letters.replace(/([^aeiouy])e$/, "$1");
    const groups = stem.match(/[aeiouy]+/g);
    return Math.max(1, groups ? groups.length : 1);
}

function round2(value) {
    return Math.round(value * 100) / 100;
}

function interpretation(score) {
    if (score >= 90) return "very easy (about 5th grade)";
    if (score >= 80) return "easy (about 6th grade)";
    if (score >= 70) return "fairly easy (about 7th grade)";
    if (score >= 60) return "standard (about 8th-9th grade)";
    if (score >= 50) return "fairly difficult (about 10th-12th grade)";
    if (score >= 30) return "difficult (college level)";
    return "very difficult (graduate level)";
}

export const readabilityTools = [
    [
        "readability_score",
        "Estimate English readability: Flesch Reading Ease, Flesch-Kincaid Grade Level, and word/sentence/syllable counts. Syllables use a vowel-group heuristic, so treat scores as estimates.",
        {
            text: z.string().max(100000).describe("English text to score"),
        },
        async ({ text }) => {
            const words = wordsOf(text);
            if (words.length === 0) {
                return { error: "text contains no words to score" };
            }
            const sentenceMarks = text.match(/[.!?]+/g);
            const sentences = Math.max(1, sentenceMarks ? sentenceMarks.length : 1);
            const syllables = words.reduce(
                (sum, word) => sum + syllablesIn(word),
                0,
            );
            const wordsPerSentence = words.length / sentences;
            const syllablesPerWord = syllables / words.length;
            const fleschReadingEase =
                206.835 - 1.015 * wordsPerSentence - 84.6 * syllablesPerWord;
            const fleschKincaidGrade =
                0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59;
            return {
                words: words.length,
                sentences,
                syllables,
                wordsPerSentence: round2(wordsPerSentence),
                syllablesPerWord: round2(syllablesPerWord),
                fleschReadingEase: round2(fleschReadingEase),
                fleschKincaidGrade: round2(fleschKincaidGrade),
                interpretation: interpretation(fleschReadingEase),
            };
        },
    ],
    [
        "reading_time",
        "Estimate how long a text takes to read silently (default 200 words per minute) and to read aloud (150 words per minute).",
        {
            text: z.string().max(1000000).describe("Text to time"),
            wordsPerMinute: z
                .number()
                .positive()
                .max(2000)
                .optional()
                .describe("Silent reading speed in words per minute (default 200)"),
        },
        async ({ text, wordsPerMinute }) => {
            const words = wordsOf(text).length;
            const wpm = wordsPerMinute ?? 200;
            const readingMinutes = words / wpm;
            const speakingMinutes = words / 150;
            return {
                words,
                wordsPerMinute: wpm,
                readingMinutes: round2(readingMinutes),
                readingSeconds: Math.round(readingMinutes * 60),
                speakingMinutes: round2(speakingMinutes),
                speakingSeconds: Math.round(speakingMinutes * 60),
            };
        },
    ],
];
