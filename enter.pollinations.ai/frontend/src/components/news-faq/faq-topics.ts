import faqMarkdown from "../../../../POLLEN_FAQ.md?raw";
import { parseHeading } from "./faq-heading.ts";

// Level 2 headings group the level 3 questions in both GitHub and the dashboard.
export const faqTopics = faqMarkdown
    .split(/^## /m)
    .slice(1)
    .map((topic) => {
        const [topicHeading, ...entries] = topic.split(/^### /m);
        const {
            question: title,
            anchors: [id],
        } = parseHeading(topicHeading.trim());
        const questions = entries.map((entry) => {
            const [heading, ...answer] = entry.split("\n");
            return {
                ...parseHeading(heading.trim()),
                answer: answer.join("\n").trim(),
            };
        });
        return { id, title, questions };
    });

export function findFaqTopic(hash: string) {
    return faqTopics.find(
        ({ id, questions }) =>
            hash === `faq-${id}` ||
            questions.some((item) => item.anchors.includes(hash)),
    );
}
