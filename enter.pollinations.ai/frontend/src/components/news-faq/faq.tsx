import {
    ChevronIcon,
    CodeIcon,
    cn,
    EarningsIcon,
    Eyebrow,
    GlobeIcon,
    InlineLink,
    Section,
    ShieldCheckIcon,
    SparklesIcon,
    Text,
    WalletIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import { CatalogSearchInput } from "../catalog-search-input.tsx";
import { PollenExamples } from "../models/pollen-examples.tsx";
import styles from "./faq.module.css";
import {
    type FaqQuestion,
    faqIntro,
    faqSections,
    featuredQuestions,
    findFaqQuestion,
    searchFaq,
} from "./faq-topics.ts";

const sectionIcons: Record<string, ComponentType<{ className?: string }>> = {
    about: GlobeIcon,
    "what-you-can-use": SparklesIcon,
    "using-the-api": CodeIcon,
    paying: WalletIcon,
    "building-and-earning": EarningsIcon,
    trust: ShieldCheckIcon,
};

function selectAnswer(
    previous: ReadonlyMap<string, boolean>,
    questionId?: string,
) {
    // Keep visited answers mounted so they can animate closed.
    const next = new Map(previous);
    for (const [id, isOpen] of previous) {
        if (isOpen) next.set(id, false);
    }
    return questionId ? next.set(questionId, true) : next;
}

function keepQuestionInView(questionId: string, closingId: string) {
    const question = document.getElementById(questionId);
    const closingAnswer = document.getElementById(`${closingId}-answer`);
    if (!question || !closingAnswer) return;

    // A long answer above the selected question can pull it offscreen.
    requestAnimationFrame(() => {
        const animations = closingAnswer.getAnimations();
        void Promise.allSettled(
            animations.map((animation) => animation.finished),
        ).then(() => {
            if (
                question.querySelector('button[aria-expanded="true"]') &&
                question.getBoundingClientRect().top < 0
            ) {
                question.scrollIntoView({
                    block: "start",
                    behavior: "instant",
                });
            }
        });
    });
}

export function FAQ() {
    const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
    const [query, setQuery] = useState("");
    const [browsing, setBrowsing] = useState(false);
    const openedByClick = useRef<string>(null);
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();

    const toggleQuestion = (anchors: string[]) => {
        const [questionId] = anchors;
        const isOpen = expanded.get(questionId);
        setExpanded((prev) =>
            isOpen
                ? new Map(prev).set(questionId, false)
                : selectAnswer(prev, questionId),
        );
        if (!isOpen) {
            const closing = [...expanded].find(([, isOpen]) => isOpen);
            if (closing) keepQuestionInView(questionId, closing[0]);
        }
        if (!isOpen || anchors.includes(hash)) {
            const nextHash = isOpen ? "" : questionId;
            openedByClick.current = nextHash;
            void navigate({
                to: "/help",
                hash: nextHash,
                resetScroll: false,
                hashScrollIntoView: false,
            });
        }
    };

    // A link to a question shows it, opens it, then scrolls to it.
    // Going back to the bare page closes the open answer.
    useEffect(() => {
        const clickedHash = openedByClick.current;
        openedByClick.current = null;
        if (hash === clickedHash) return;
        const item = findFaqQuestion(hash);
        const questionId = item?.anchors[0];
        setExpanded((prev) => selectAnswer(prev, questionId));
        if (!item || !questionId) return;
        setQuery("");
        if (!featuredQuestions.includes(item)) setBrowsing(true);
        const timeout = window.setTimeout(() => {
            document.getElementById(questionId)?.scrollIntoView({
                behavior: window.matchMedia("(prefers-reduced-motion: reduce)")
                    .matches
                    ? "instant"
                    : "smooth",
                block: "start",
            });
        }, 500);
        return () => window.clearTimeout(timeout);
    }, [hash]);

    const results = query.trim() ? searchFaq(query) : undefined;
    const showAll = browsing && !results;
    const questionList = (questions: FaqQuestion[]) => (
        <div className="flex flex-col gap-2 sm:gap-2.5">
            {questions.map((item) => (
                <FAQQuestion
                    key={item.anchors[0]}
                    item={item}
                    open={expanded.get(item.anchors[0])}
                    onToggle={() => toggleQuestion(item.anchors)}
                />
            ))}
        </div>
    );

    return (
        <div
            id="faq"
            className="flex scroll-mt-16 flex-col gap-3 lg:scroll-mt-10"
        >
            <Section title="How Pollinations works">
                <Markdown className={styles.answer}>{faqIntro}</Markdown>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <CatalogSearchInput
                        label="Search help"
                        value={query}
                        onChange={setQuery}
                    />
                    <InlineLink
                        as="button"
                        type="button"
                        size="sm"
                        onClick={() => {
                            setQuery("");
                            setBrowsing(!showAll);
                        }}
                    >
                        {showAll
                            ? "Show starting questions"
                            : "Browse all topics"}
                    </InlineLink>
                </div>
            </Section>
            {results ? (
                <Section title="Search results">
                    {results.length > 0 ? (
                        questionList(results)
                    ) : (
                        <Text>
                            No answer matches these words. Try other words or
                            browse all topics.
                        </Text>
                    )}
                </Section>
            ) : showAll ? (
                faqSections.map(({ id, title, groups }) => (
                    <Section key={id} title={title}>
                        {groups.map((group) => (
                            <div
                                key={group.title}
                                className="flex flex-col gap-2"
                            >
                                <Eyebrow as="h3">{group.title}</Eyebrow>
                                {questionList(group.questions)}
                            </div>
                        ))}
                    </Section>
                ))
            ) : (
                <Section title="Start here">
                    {questionList(featuredQuestions)}
                </Section>
            )}
        </div>
    );
}

function FAQQuestion({
    item: {
        anchors: [questionId],
        question,
        answer,
        sectionId,
    },
    open,
    onToggle,
}: {
    item: FaqQuestion;
    open: boolean | undefined;
    onToggle: () => void;
}) {
    const Icon = sectionIcons[sectionId];
    const isOpen = open === true;

    return (
        <div
            id={questionId}
            className="min-w-0 scroll-mt-20 rounded-card bg-surface-opaque"
        >
            <h4>
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={isOpen}
                    aria-controls={`${questionId}-answer`}
                    className={cn(
                        "polli-control flex w-full cursor-pointer items-center gap-3 rounded-card px-3 py-2.5 text-left text-base font-semibold text-theme-text-strong transition-colors sm:px-4",
                        !isOpen && "hover:bg-theme-fill-wash",
                    )}
                >
                    <span className="grid size-8 shrink-0 place-items-center text-theme-text-muted">
                        <Icon className="size-[18px]" />
                    </span>
                    <span className="flex-1">{question}</span>
                    <ChevronIcon
                        expanded={isOpen}
                        className="size-4 text-theme-text-muted motion-reduce:transition-none!"
                    />
                </button>
            </h4>
            <div
                id={`${questionId}-answer`}
                inert={!isOpen}
                className={cn(
                    "grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 motion-safe:ease-out",
                    isOpen
                        ? "grid-rows-[1fr] opacity-100"
                        : "grid-rows-[0fr] opacity-0",
                )}
            >
                <div className="min-h-0 overflow-clip">
                    {open !== undefined && (
                        <div className="flex flex-col gap-4 p-3.5 font-normal text-theme-text-base sm:p-4">
                            <Markdown className={styles.answer}>
                                {answer}
                            </Markdown>
                            {questionId ===
                                "how-much-does-a-generation-cost" && (
                                <PollenExamples />
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
