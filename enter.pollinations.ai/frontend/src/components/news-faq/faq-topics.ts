import faqMarkdown from "../../../../POLLEN_FAQ.md?raw";
import { parseHeading } from "./faq-heading.ts";

// POLLEN_FAQ.md: text before the first "## " is the opening, then
// "## Section", "### Group" and "#### Question" with its answer.
const [opening, ...sectionBlocks] = faqMarkdown.split(/^## /m);

export const faqIntro = opening.replace(/^# .*\n/, "").trim();

export const faqSections = sectionBlocks.map((sectionBlock) => {
    const [sectionHeading, ...groupBlocks] = sectionBlock.split(/^### /m);
    const {
        question: title,
        anchors: [id],
    } = parseHeading(sectionHeading.trim());
    const groups = groupBlocks.map((groupBlock) => {
        const [groupHeading, ...entries] = groupBlock.split(/^#### /m);
        const group = groupHeading.trim();
        const questions = entries.map((entry) => {
            const [heading, ...answer] = entry.split("\n");
            return {
                ...parseHeading(heading.trim()),
                answer: answer.join("\n").trim(),
                sectionId: id,
                group,
            };
        });
        return { title: group, questions };
    });
    return { id, title, groups };
});

export type FaqQuestion =
    (typeof faqSections)[number]["groups"][number]["questions"][number];

export const faqQuestions = faqSections.flatMap(({ groups }) =>
    groups.flatMap(({ questions }) => questions),
);

export function findFaqQuestion(hash: string) {
    return faqQuestions.find(({ anchors }) => anchors.includes(hash));
}

// The six questions shown before anyone searches or browses.
export const featuredQuestions = [
    "what-can-i-make-without-coding",
    "can-i-try-it-without-a-credit-card",
    "where-do-i-start-building-my-own-app",
    "how-much-does-a-generation-cost",
    "who-pays-when-i-connect-to-an-app",
    "who-can-see-what-i-upload-or-generate",
].flatMap((anchor) => findFaqQuestion(anchor) ?? []);

// Words people type that the answers do not use.
const SEARCH_ALIASES: Record<string, string[]> = {
    pollen: ["balance"],
    "2fa": ["two-factor"],
    price: ["cost"],
    pricing: ["cost"],
};

const STOP_WORDS = new Set(
    "a an and are can do does for how i in is it my of on or the to what when where which who why with you".split(
        " ",
    ),
);

const searchable = faqQuestions.map((item) => ({
    item,
    title: item.question.toLowerCase(),
    body: `${item.group} ${item.answer}`.toLowerCase(),
}));

/** Questions that match the most search words, title matches first. */
export function searchFaq(query: string) {
    const terms = query
        .toLowerCase()
        .split(/[^\w'-]+/)
        .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
        // "keys" also finds "key"; a substring match covers the reverse.
        .map((word) => (word.length > 3 ? word.replace(/s$/, "") : word))
        .map((word) => [word, ...(SEARCH_ALIASES[word] ?? [])]);

    const scored = searchable.map(({ item, title, body }) => {
        const inTitle = terms.filter((words) =>
            words.some((word) => title.includes(word)),
        ).length;
        const matched = terms.filter((words) =>
            words.some((word) => title.includes(word) || body.includes(word)),
        ).length;
        return { item, matched, inTitle };
    });
    const best = Math.max(0, ...scored.map(({ matched }) => matched));
    if (best === 0) return [];
    return scored
        .filter(({ matched }) => matched === best)
        .sort((a, b) => b.inTitle - a.inTitle)
        .slice(0, 12)
        .map(({ item }) => item);
}
