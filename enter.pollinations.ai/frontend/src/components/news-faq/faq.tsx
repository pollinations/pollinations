import {
    ArrowRightIcon,
    CardIcon,
    ChatIcon,
    ChevronIcon,
    CodeIcon,
    cn,
    EarningsIcon,
    GlobeIcon,
    KeyIcon,
    LayersIcon,
    PlayIcon,
    ReceiptIcon,
    RocketIcon,
    ShieldCheckIcon,
    SproutIcon,
    Surface,
    WalletIcon,
    WarningIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import faqMarkdown from "../../../../POLLEN_FAQ.md?raw";
import { PollenExamples } from "../models/pollen-examples.tsx";
import styles from "./faq.module.css";
import { parseHeading } from "./faq-heading.ts";

const topicStyles: Partial<
    Record<
        string,
        { icon: ComponentType<{ className?: string }>; tone: string }
    >
> = {
    "getting-started": { icon: RocketIcon, tone: styles.green },
    "credits-billing": { icon: WalletIcon, tone: styles.amber },
    "build-publish": { icon: CodeIcon, tone: styles.purple },
    "privacy-support": { icon: ShieldCheckIcon, tone: styles.blue },
};

const questionIcons: Partial<
    Record<string, ComponentType<{ className?: string }>>
> = {
    "what-can-i-create-with-pollen": PlayIcon,
    "can-i-try-pollinations-without-a-credit-card": CardIcon,
    "how-do-quests-work": SproutIcon,
    "how-do-i-add-or-earn-credit": WalletIcon,
    "how-much-does-a-generation-cost": ReceiptIcon,
    "what-are-quest-and-paid-balances": LayersIcon,
    "why-was-my-request-refused-when-i-still-have-credit": WarningIcon,
    "which-api-key-should-i-use": KeyIcon,
    "what-is-pollinations-pay": EarningsIcon,
    "is-pollinations-a-coding-tool-or-app-builder": GlobeIcon,
    "can-i-build-my-own-agent": CodeIcon,
    "who-can-see-my-uploaded-files": ShieldCheckIcon,
    "where-can-i-get-help": ChatIcon,
};

// Level 2 headings group the level 3 questions in both the README and dashboard.
const faqTopics = faqMarkdown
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
        const visual = topicStyles[id] ?? { icon: ChatIcon, tone: styles.blue };
        return { id, title, questions, ...visual };
    });

export function FAQ() {
    const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
    const openedByClick = useRef<string>(null);
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();

    const toggleQuestion = (anchors: string[]) => {
        const [questionId] = anchors;
        const isOpen = expanded.get(questionId);
        setExpanded((prev) => new Map(prev).set(questionId, !isOpen));
        if (!isOpen || anchors.includes(hash)) {
            const nextHash = isOpen ? "" : questionId;
            openedByClick.current = nextHash;
            void navigate({
                to: "/news",
                hash: nextHash,
                resetScroll: false,
                hashScrollIntoView: false,
            });
        }
    };

    // Auto-expand FAQ item when navigating via anchor link.
    useEffect(() => {
        const clickedHash = openedByClick.current;
        openedByClick.current = null;
        if (!hash || hash === clickedHash) return;
        const item = faqTopics
            .flatMap((topic) => topic.questions)
            .find((item) => item.anchors.includes(hash));
        if (!item) return;

        const [questionId] = item.anchors;
        setExpanded((prev) => new Map(prev).set(questionId, true));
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

    return (
        <>
            <nav
                aria-label="FAQ topics"
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
            >
                {faqTopics.map(({ id, title, icon: Icon, tone }) => {
                    return (
                        <Link
                            key={id}
                            to="/news"
                            hash={`faq-${id}`}
                            activeOptions={{ exact: true, includeHash: true }}
                            resetScroll={false}
                            className={cn(
                                "polli-control flex flex-col items-start gap-2.5 rounded-card bg-(--faq-tint) px-3 py-3 text-left text-sm font-semibold text-(--faq-ink) hover:underline sm:px-3.5",
                                tone,
                            )}
                        >
                            <Icon className="size-5" />
                            <span className="flex w-full items-center justify-between gap-1">
                                {title}
                                <ArrowRightIcon className="size-3.5 shrink-0" />
                            </span>
                        </Link>
                    );
                })}
            </nav>
            {faqTopics.map(({ id, title, questions, tone }) => (
                <section
                    key={id}
                    id={`faq-${id}`}
                    aria-labelledby={`faq-${id}-title`}
                    className={cn("flex scroll-mt-20 flex-col gap-2.5", tone)}
                >
                    <h3
                        id={`faq-${id}-title`}
                        className="mb-0.5 flex items-center gap-2.5 px-1 font-body text-base font-semibold text-theme-text-strong"
                    >
                        <span
                            aria-hidden="true"
                            className="h-4 w-1 rounded-full bg-(--faq-ink)"
                        />
                        {title}
                    </h3>
                    {questions.map((item) => {
                        const [questionId] = item.anchors;
                        return (
                            <FAQQuestion
                                key={questionId}
                                item={item}
                                open={expanded.get(questionId)}
                                onToggle={() => toggleQuestion(item.anchors)}
                            />
                        );
                    })}
                </section>
            ))}
        </>
    );
}

function FAQQuestion({
    item: {
        anchors: [questionId],
        question,
        answer,
    },
    open,
    onToggle,
}: {
    item: (typeof faqTopics)[number]["questions"][number];
    open: boolean | undefined;
    onToggle: () => void;
}) {
    const Icon = questionIcons[questionId] ?? ChatIcon;
    const isOpen = open === true;

    return (
        <Surface
            id={questionId}
            className="scroll-mt-20 polli:p-0 polli:sm:p-0"
        >
            <h4>
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={isOpen}
                    aria-controls={`${questionId}-answer`}
                    className={cn(
                        "polli-control flex w-full items-center gap-3 px-3 py-2.5 text-left font-semibold text-theme-text-strong transition-colors hover:bg-(--faq-tint) focus-visible:bg-(--faq-tint) sm:px-4",
                        isOpen
                            ? "rounded-t-card bg-(--faq-tint)"
                            : "rounded-card",
                    )}
                >
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-(--faq-tint) text-(--faq-ink)">
                        <Icon className="size-4" />
                    </span>
                    <span className="flex-1">{question}</span>
                    <ChevronIcon
                        expanded={isOpen}
                        className="size-4 text-(--faq-ink) motion-reduce:transition-none!"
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
                            <Markdown
                                className={cn(
                                    styles.answer,
                                    questionId ===
                                        "what-are-quest-and-paid-balances" &&
                                        styles.balances,
                                    questionId === "what-is-pollinations-pay" &&
                                        styles.earnings,
                                )}
                            >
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
        </Surface>
    );
}
