import { expect, it } from "vitest";
import { parseHeading } from "../frontend/src/components/news-faq/faq-heading.ts";
import {
    faqQuestions,
    faqSections,
    featuredQuestions,
    findFaqQuestion,
    searchFaq,
} from "../frontend/src/components/news-faq/faq-topics.ts";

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

it("reads sections, groups and questions from the Help file", () => {
    expect(faqSections.map(({ id }) => id)).toEqual([
        "about",
        "what-you-can-use",
        "using-the-api",
        "paying",
        "building-and-earning",
        "trust",
    ]);
    for (const { groups } of faqSections) {
        expect(groups.length).toBeGreaterThan(0);
        for (const { title, questions } of groups) {
            expect(title).not.toBe("");
            expect(questions.length).toBeGreaterThan(0);
        }
    }
    for (const { question, answer } of faqQuestions) {
        expect(question).not.toBe("");
        expect(answer).not.toBe("");
    }
});

it("gives every question its own link targets", () => {
    const anchors = faqQuestions.flatMap((item) => item.anchors);
    expect(new Set(anchors).size).toBe(anchors.length);
});

it("links inside answers point at a question", () => {
    for (const { answer } of faqQuestions) {
        for (const [, anchor] of answer.matchAll(/\]\(#([\w-]+)\)/g)) {
            expect(findFaqQuestion(anchor), anchor).toBeDefined();
        }
    }
});

it("shows six starting questions", () => {
    expect(featuredQuestions).toHaveLength(6);
});

// Links that pages, emails and other sites already use.
it.each([
    ["what-can-i-create-with-pollen", "what-can-i-make-without-coding"],
    [
        "can-i-try-pollinations-without-a-credit-card",
        "can-i-try-it-without-a-credit-card",
    ],
    ["how-do-quests-work", "what-is-a-quest"],
    ["how-do-i-add-or-earn-credit", "how-do-i-pay"],
    ["how-do-i-get-pollen", "how-do-i-pay"],
    ["what-are-quest-and-paid-balances", "how-do-i-pay"],
    ["how-does-my-pollen-wallet-work", "how-do-i-pay"],
    ["what-is-pollen", "how-much-does-a-generation-cost"],
    ["how-much-does-a-generation-cost", "how-much-does-a-generation-cost"],
    ["what-payment-options-are-available", "which-payment-methods-can-i-use"],
    [
        "why-was-my-request-refused-when-i-still-have-credit",
        "why-was-my-request-refused-when-i-still-have-credit",
    ],
    ["which-api-key-should-i-use", "which-key-should-i-use"],
    ["what-is-pollinations-pay", "pollinations-pay"],
    [
        "is-pollinations-a-coding-tool-or-app-builder",
        "is-it-an-app-builder-or-a-coding-tool",
    ],
    ["can-i-build-my-own-agent", "agents"],
    ["can-i-bring-my-own-model", "community-models"],
    ["who-can-see-my-uploaded-files", "who-can-see-what-i-upload-or-generate"],
    ["where-can-i-get-help", "where-do-i-get-help"],
])("keeps the old link #%s working", (hash, questionId) => {
    expect(findFaqQuestion(hash)?.anchors[0]).toBe(questionId);
});

it("finds nothing for a fragment that is not a question", () => {
    expect(findFaqQuestion("changelog")).toBeUndefined();
});

it.each([
    ["pollen", "how-do-i-pay"],
    ["who pays", "who-pays-when-i-connect-to-an-app"],
    ["who can see my files", "who-can-see-what-i-upload-or-generate"],
    ["credit card", "can-i-try-it-without-a-credit-card"],
    ["refund", "can-i-get-a-refund"],
    ["rate limits", "are-there-rate-limits-and-where-do-i-see-them"],
    ["my key leaked", "my-key-leaked-what-do-i-do"],
    ["delete account", "how-do-i-delete-my-account-and-my-data"],
])('search for "%s" finds the answer', (query, questionId) => {
    expect(searchFaq(query).map((item) => item.anchors[0])).toContain(
        questionId,
    );
});

it("search returns nothing for words no answer uses", () => {
    expect(searchFaq("zzzz qqqq")).toEqual([]);
});
