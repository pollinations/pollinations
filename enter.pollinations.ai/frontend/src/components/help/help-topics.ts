import markdown from "../../../../HELP.md?raw";
import { parseHelp } from "./parse-help.ts";

export const helpSections = parseHelp(markdown);
export const helpQuestions = helpSections.flatMap(({ questions }) => questions);
export type HelpQuestion = (typeof helpQuestions)[number];

export function findHelpQuestion(hash: string) {
    return helpQuestions.find(({ anchors }) => anchors.includes(hash));
}

const stopWords = new Set(
    "a an and are can did do does for from get how i in is it me my of on or the to was what when where which who why will with you".split(
        " ",
    ),
);

function words(text: string) {
    return text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word && !stopWords.has(word));
}

const index = helpQuestions.map((item) => {
    // Match visible words, not formatting or the URLs behind links.
    const text = item.answer
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[*`]/g, "")
        .replace(/^(?:-|\d+\.) /gm, "");
    const phrases = [item.question, ...item.aliases].map((label) =>
        words(label).join(" "),
    );
    return {
        item: { ...item, preview: text.split("\n")[0] },
        phrases,
        labels: phrases.join(" ").split(" "),
        body: words(text),
    };
});

export function searchHelp(query: string) {
    const tokens = words(query);
    const terms = [...new Set(tokens)];
    if (!terms.length) return [];

    const phrase = tokens.join(" ");
    const ranked = index.map(({ item, phrases, labels, body }) => {
        let score = phrases.includes(phrase) ? 4 * terms.length : 0;
        let matched = 0;
        for (const term of terms) {
            const matches = (word: string) =>
                word === term || word === `${term}s` || `${word}s` === term;
            if (labels.some(matches)) score += 3;
            else if (
                term.length >= 2 &&
                labels.some((word) => word.startsWith(term))
            )
                score += 2;
            else if (body.some(matches)) score += 1;
            else continue;
            matched++;
        }
        // A two-word query can have one clear subject ("sandbox hourly").
        // A lone verb such as "delete" must not surface unrelated actions.
        const relevant =
            matched === terms.length ||
            (matched > terms.length / 2 && score > matched) ||
            (terms.length === 2 &&
                terms.some((term) => phrases.includes(term)));
        return { item, score, matched, relevant };
    });

    // Only fall back to related answers when no answer covers every term.
    const best = Math.max(...ranked.map(({ matched }) => matched));
    return ranked
        .filter(({ matched, relevant }) => relevant && matched === best)
        .sort((a, b) => b.score - a.score)
        .slice(0, 12)
        .map(({ item }) => item);
}
