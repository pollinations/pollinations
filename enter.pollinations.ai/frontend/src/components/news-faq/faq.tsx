import {
    CardIcon,
    ChatIcon,
    ChevronIcon,
    CloudUploadIcon,
    cn,
    EarningsIcon,
    GlobeIcon,
    KeyIcon,
    LayersIcon,
    MailIcon,
    PlayIcon,
    PlusIcon,
    ReceiptIcon,
    Section,
    ShieldCheckIcon,
    SproutIcon,
    WarningIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import { PollenExamples } from "../models/pollen-examples.tsx";
import styles from "./faq.module.css";
import { faqTopics, findFaqTopic } from "./faq-topics.ts";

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

    // Expand the answer before scrolling to a linked question.
    useEffect(() => {
        const clickedHash = openedByClick.current;
        openedByClick.current = null;
        if (!hash || hash === clickedHash) return;
        const item = findFaqTopic(hash)?.questions.find((item) =>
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
            {faqTopics.map(({ id, title, questions }) => (
                <Section
                    key={id}
                    id={`faq-${id}`}
                    title={title}
                    className="polli:scroll-mt-20"
                >
                    <div className="flex flex-col gap-2 sm:gap-2.5">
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
                </Section>
            ))}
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
                        "polli-control flex w-full cursor-pointer items-center gap-3 bg-surface-opaque px-3 py-2.5 text-left text-base font-semibold text-theme-text-strong transition-colors hover:bg-theme-fill-wash sm:px-4",
                        isOpen ? "rounded-t-card" : "rounded-card",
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
