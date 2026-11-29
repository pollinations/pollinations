import {
    CardIcon,
    ChatIcon,
    ChevronIcon,
    CloudUploadIcon,
    CodeIcon,
    cn,
    EarningsIcon,
    GlobeIcon,
    Heading,
    KeyIcon,
    LayersIcon,
    MailIcon,
    PlayIcon,
    PlusIcon,
    ReceiptIcon,
    RocketIcon,
    ShieldCheckIcon,
    SproutIcon,
    WalletIcon,
    WarningIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import { PollenExamples } from "../models/pollen-examples.tsx";
import styles from "./faq.module.css";
import { faqTopics, findFaqTopic } from "./faq-topics.ts";

const topicStyles: Partial<
    Record<
        string,
        { icon: ComponentType<{ className?: string }>; tone: string }
    >
> = {
    "getting-started": { icon: RocketIcon, tone: styles.green },
    "credits-billing": { icon: WalletIcon, tone: styles.amber },
    "build-publish": { icon: CodeIcon, tone: styles.purple },
};

const questionIcons: Partial<
    Record<string, ComponentType<{ className?: string }>>
> = {
    "what-can-i-create-with-pollen": PlayIcon,
    "can-i-try-pollinations-without-a-credit-card": CardIcon,
    "how-do-quests-work": SproutIcon,
    "how-do-i-add-or-earn-credit": PlusIcon,
    "how-much-does-a-generation-cost": ReceiptIcon,
    "what-are-quest-and-paid-balances": LayersIcon,
    "why-was-my-request-refused-when-i-still-have-credit": WarningIcon,
    "which-api-key-should-i-use": KeyIcon,
    "what-is-pollinations-pay": EarningsIcon,
    "is-pollinations-a-coding-tool-or-app-builder": GlobeIcon,
    "can-i-build-my-own-agent": CloudUploadIcon,
    "who-can-see-my-uploaded-files": ShieldCheckIcon,
    "where-can-i-get-help": MailIcon,
};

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
                to: "/faq",
                hash: nextHash,
                resetScroll: false,
                hashScrollIntoView: false,
            });
        }
    };

    // Reveal the containing topic before scrolling to a linked question.
    useEffect(() => {
        const clickedHash = openedByClick.current;
        openedByClick.current = null;
        if (!hash || hash === clickedHash) return;
        const topic = findFaqTopic(hash);
        if (!topic) return;
        const card = document.getElementById(`faq-${topic.id}`);
        if (card instanceof HTMLDetailsElement) card.open = true;

        const item = topic.questions.find((item) =>
            item.anchors.includes(hash),
        );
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
        <div
            id="faq"
            className="flex scroll-mt-16 flex-col gap-3 lg:scroll-mt-10"
        >
            {faqTopics.map(({ id, title, questions }) => {
                const { icon: Icon, tone } = topicStyles[id] ?? {
                    icon: ChatIcon,
                    tone: styles.blue,
                };
                return (
                    <details
                        key={id}
                        id={`faq-${id}`}
                        className={cn(
                            "group/topic scroll-mt-20 rounded-card bg-surface-opaque",
                            tone,
                        )}
                    >
                        <summary className="polli-control cursor-pointer list-none rounded-card [&::-webkit-details-marker]:hidden">
                            <Heading
                                as="h2"
                                size="section"
                                className="flex min-h-15 items-center gap-2.5 px-4 py-3 sm:gap-3 sm:px-7"
                            >
                                <Icon className="size-5 shrink-0 text-(--faq-ink)" />
                                <span className="min-w-0 flex-1">{title}</span>
                                <span
                                    aria-hidden="true"
                                    className="flex shrink-0 items-center gap-1.5 rounded-full bg-surface-block px-2.5 py-1 font-body text-xs font-semibold tracking-normal text-(--faq-ink)"
                                >
                                    <span className="group-open/topic:hidden">
                                        Open more
                                    </span>
                                    <span className="hidden group-open/topic:inline">
                                        Show less
                                    </span>
                                    <ChevronIcon className="size-4 group-open/topic:rotate-180 motion-reduce:transition-none!" />
                                </span>
                            </Heading>
                        </summary>
                        <div className="flex flex-col gap-2 p-2 sm:gap-2.5 sm:p-3">
                            {questions.map((item) => {
                                const [questionId] = item.anchors;
                                return (
                                    <FAQQuestion
                                        key={questionId}
                                        item={item}
                                        open={expanded.get(questionId)}
                                        onToggle={() =>
                                            toggleQuestion(item.anchors)
                                        }
                                    />
                                );
                            })}
                        </div>
                    </details>
                );
            })}
        </div>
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
        <div id={questionId} className="min-w-0 scroll-mt-20">
            <h4>
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={isOpen}
                    aria-controls={`${questionId}-answer`}
                    className={cn(
                        "polli-control flex w-full cursor-pointer items-center gap-3 bg-(--faq-tint)/60 px-3 py-2.5 text-left text-base font-semibold text-theme-text-strong transition-colors hover:bg-(--faq-tint)/80 sm:px-4",
                        isOpen ? "rounded-t-card" : "rounded-card",
                    )}
                >
                    <span className="grid size-8 shrink-0 place-items-center text-(--faq-ink)">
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
                    "grid rounded-b-card bg-surface-block motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 motion-safe:ease-out",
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
        </div>
    );
}
