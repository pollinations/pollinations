import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
    HelpContacts,
    StaticHelp,
} from "../frontend/src/components/help/help-layout.tsx";
import {
    findHelpQuestion,
    helpQuestions,
    helpSections,
    searchHelp,
} from "../frontend/src/components/help/help-topics.ts";
import { parseHeading } from "../frontend/src/components/help/parse-help.ts";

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

it("reads topics and questions from the Help file", () => {
    for (const { id, title, questions } of helpSections) {
        expect(id).not.toBe("");
        expect(title).not.toBe("");
        expect(questions.length).toBeGreaterThan(0);
    }
    for (const { question, answer } of helpQuestions) {
        expect(question).not.toBe("");
        expect(answer).not.toBe("");
    }
});

it("gives every question its own link targets", () => {
    const anchors = helpQuestions.flatMap((item) => item.anchors);
    expect(new Set(anchors).size).toBe(anchors.length);
});

it("renders closed, readable answers and working links before JavaScript loads", () => {
    const html = renderToStaticMarkup(
        createElement(StaticHelp, { sections: helpSections }),
    );
    expect(html.match(/<details\b/g)).toHaveLength(helpQuestions.length);
    expect(html).not.toMatch(/<details\b[^>]*\sopen\b/);
    expect(html).toContain('href="#start-here"');
    expect(html).toContain('href="#contact"');
    expect(html.match(/id="contact"/g)).toHaveLength(1);
    expect(html).toContain('id="what-is-pollen"');
    expect(html).toContain('href="https://pollinations.ai/play"');
    expect(html).not.toContain("<!-- search:");
});

it("offers copy controls for both support addresses without opening a mail app", () => {
    const html = renderToStaticMarkup(createElement(HelpContacts));
    expect(html).not.toContain("mailto:");
    expect(html).toContain(">hello@pollinations.ai<");
    expect(html).toContain(">billing@pollinations.ai<");
    expect(html).toContain(
        'aria-label="Copy general support email address, hello@pollinations.ai"',
    );
    expect(html).toContain(
        'aria-label="Copy billing email address, billing@pollinations.ai"',
    );
    expect(html).toContain(
        'href="https://github.com/pollinations/pollinations/issues"',
    );
});

it("links inside answers point at a question", () => {
    for (const { answer } of helpQuestions) {
        for (const [, anchor] of answer.matchAll(/\]\(#([\w-]+)\)/g)) {
            expect(findHelpQuestion(anchor), anchor).toBeDefined();
        }
    }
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
    ["play", "where-should-i-start"],
    ["what-is-pollinations", "what-is-pollinations"],
    ["is-it-open-source", "what-is-pollinations"],
    ["who-is-behind-pollinations", "what-is-pollinations"],
    ["sandboxes", "sandboxes"],
])("keeps the old link #%s working", (hash, questionId) => {
    expect(findHelpQuestion(hash)?.anchors[0]).toBe(questionId);
});

it("finds nothing for a fragment that is not a question", () => {
    expect(findHelpQuestion("changelog")).toBeUndefined();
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
    expect(searchHelp(query).map((item) => item.anchors[0])).toContain(
        questionId,
    );
});

it("search returns nothing for words no answer uses", () => {
    expect(searchHelp("zzzz qqqq")).toEqual([]);
});

it.each([
    ["quest", "what-is-a-quest"],
    ["how do I get free credits", "what-is-a-quest"],
    ["free models", "can-i-try-it-without-a-credit-card"],
    ["rate limit", "are-there-rate-limits-and-where-do-i-see-them"],
    ["api key", "which-key-should-i-use"],
    ["login", "how-do-i-sign-in-and-how-do-i-keep-my-account-safe"],
    ["delete file", "why-cant-i-delete-a-generated-file"],
    ["promo", "redeem-code"],
    ["why was I charged twice", "can-i-get-a-refund"],
    ["coupon", "redeem-code"],
    ["referral", "invite-friends"],
    ["byop", "pollinations-pay"],
    ["contact", "where-do-i-get-help"],
    ["license", "who-owns-what-i-generate"],
    ["payout", "when-are-earnings-credited-and-can-i-withdraw-them"],
    ["cancel subscription", "how-do-i-top-up-and-is-there-a-subscription"],
    ["how do I cancel auto top-up", "how-does-auto-top-up-work"],
    ["minimum age", "how-do-i-sign-in-and-how-do-i-keep-my-account-safe"],
    ["sandbox price", "sandboxes"],
    ["own images", "who-owns-what-i-generate"],
    ["company", "what-is-pollinations"],
    ["is it open source", "what-is-pollinations"],
    ["who is behind Pollinations", "what-is-pollinations"],
    [
        "nsfw",
        "what-am-i-not-allowed-to-generate-and-why-was-i-blocked-or-suspended",
    ],
    [
        "adult",
        "what-am-i-not-allowed-to-generate-and-why-was-i-blocked-or-suspended",
    ],
    [
        "banned",
        "what-am-i-not-allowed-to-generate-and-why-was-i-blocked-or-suspended",
    ],
    [
        "moderation",
        "what-am-i-not-allowed-to-generate-and-why-was-i-blocked-or-suspended",
    ],
    ["copyright", "who-owns-what-i-generate"],
    ["gdpr", "what-data-do-you-collect-about-me"],
    ["cache", "why-did-i-get-the-same-result-twice"],
    ["domain", "is-it-an-app-builder-or-a-coding-tool"],
    ["python", "where-do-i-start-building-my-own-app"],
    ["tts", "text-and-chat"],
    ["transcribe", "text-and-chat"],
    ["svg", "text-and-chat"],
    ["watermark", "which-models-are-available-and-how-do-i-choose-one"],
    ["webhook", "sandboxes"],
    [
        "deprecated",
        "what-happens-when-a-model-is-down-and-can-i-choose-my-own-backups",
    ],
])("ranks the intended answer first for %s", (query, id) => {
    expect(searchHelp(query)[0]?.anchors[0]).toBe(id);
});

it("allows extra wording when there is a clear topic", () => {
    expect(searchHelp("sandbox hourly")[0]?.anchors[0]).toBe("sandboxes");
    expect(searchHelp("sandbox hourly price")[0]?.anchors[0]).toBe("sandboxes");
    expect(searchHelp("cancel my monthly subscription")[0]?.anchors[0]).toBe(
        "how-do-i-top-up-and-is-there-a-subscription",
    );
    expect(searchHelp("delete something")).toEqual([]);
});

it("keeps unrelated partial matches out of results", () => {
    expect(searchHelp("quest").map((item) => item.anchors[0])).not.toContain(
        "why-did-my-request-fail-or-run-slowly",
    );
    expect(
        searchHelp("delete file").map((item) => item.anchors[0]),
    ).not.toContain("how-do-i-delete-my-account-and-my-data");
    expect(searchHelp("https")).toEqual([]);
});

it.each([
    "what-limits-apply-to-free-models",
    "how-long-are-my-files-kept",
    "why-cant-i-delete-a-generated-file",
    "where-should-i-start",
])("opens the existing link #%s", (hash) => {
    expect(findHelpQuestion(hash)).toBeDefined();
});
