import { expect, it } from "vitest";
import { parseHeading } from "../frontend/src/components/news-faq/faq-heading.ts";
import { findFaqTopic } from "../frontend/src/components/news-faq/faq-topics.ts";

it.each([
    ["🔑 Which key?", ["which-key"]],
    ["🔑 Which key? {#keys}", ["keys"]],
    [
        "🔑 Which key? {#keys #secret-key #app-key}",
        ["keys", "secret-key", "app-key"],
    ],
])("keeps the question and its link targets for %s", (heading, anchors) => {
    expect(parseHeading(heading)).toEqual({
        question: "🔑 Which key?",
        anchors,
    });
});

it.each([
    ["faq-getting-started", "getting-started"],
    ["where-can-i-get-help", "getting-started"],
    ["what-are-quest-and-paid-balances", "credits-billing"],
    ["how-does-my-pollen-wallet-work", "credits-billing"],
    ["who-can-see-my-uploaded-files", "build-publish"],
    ["changelog", undefined],
])("finds the FAQ topic for fragment %s", (hash, topic) => {
    expect(findFaqTopic(hash)?.id).toBe(topic);
});
