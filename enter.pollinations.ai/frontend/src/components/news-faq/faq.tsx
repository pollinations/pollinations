import { cn, Surface } from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import faqMarkdown from "../../../../POLLEN_FAQ.md?raw";
import { PollenExamples } from "../models/pollen-examples.tsx";
import { parseHeading } from "./faq-heading.ts";

type FAQItem = {
    anchors: string[];
    question: string;
    answer: string;
};

// Parse markdown content into FAQ items
const parseFAQFromMarkdown = (markdown: string): FAQItem[] => {
    const items: FAQItem[] = [];
    const lines = markdown.split("\n");

    let currentHeading = "";
    let currentAnswer: string[] = [];

    for (const line of lines) {
        // GitHub heading aliases are handled separately from the web FAQ anchors.
        if (/^<a name="[\w-]+"><\/a>$/.test(line)) continue;
        // Check if line is a H2 heading (question)
        if (line.startsWith("## ")) {
            // Save previous FAQ item if exists
            if (currentHeading && currentAnswer.length > 0) {
                items.push({
                    ...parseHeading(currentHeading),
                    answer: currentAnswer.join("\n").trim(),
                });
            }
            // Start new question
            currentHeading = line.replace("## ", "").trim();
            currentAnswer = [];
        } else if (currentHeading) {
            // Add to current answer
            currentAnswer.push(line);
        }
    }

    // Don't forget the last item
    if (currentHeading && currentAnswer.length > 0) {
        items.push({
            ...parseHeading(currentHeading),
            answer: currentAnswer.join("\n").trim(),
        });
    }

    return items;
};

const faqData = parseFAQFromMarkdown(faqMarkdown);

type FAQProps = {
    showTitle?: boolean;
};

export const FAQ: FC<FAQProps> = ({ showTitle = true }) => {
    const [expanded, setExpanded] = useState(() => new Map<number, boolean>());
    const openedByClick = useRef<string>(null);
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();

    const toggleQuestion = (index: number) => {
        const { anchors } = faqData[index];
        const isOpen = expanded.get(index);
        setExpanded((prev) => new Map(prev).set(index, !isOpen));
        if (!isOpen || anchors.includes(hash)) {
            const nextHash = isOpen ? "" : anchors[0];
            openedByClick.current = nextHash;
            void navigate({
                to: "/news",
                hash: nextHash,
                resetScroll: false,
                hashScrollIntoView: false,
            });
        }
    };

    // Auto-expand FAQ item when navigating via anchor link
    useEffect(() => {
        const clickedHash = openedByClick.current;
        openedByClick.current = null;
        if (!hash || hash === clickedHash) return;
        const index = faqData.findIndex((item) => item.anchors.includes(hash));
        if (index === -1) return;

        setExpanded((prev) => new Map(prev).set(index, true));
        const timeout = window.setTimeout(() => {
            document.getElementById(faqData[index].anchors[0])?.scrollIntoView({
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
            {showTitle && (
                <h2 className="px-1 text-left text-lg font-semibold text-theme-text-strong sm:text-xl">
                    FAQ
                </h2>
            )}
            <div className="flex flex-col gap-4">
                {faqData.map((item, index) => {
                    const questionId = item.anchors[0];
                    const isOpen = expanded.get(index) === true;
                    return (
                        <Surface
                            key={item.question}
                            id={questionId}
                            className="scroll-mt-20 polli:p-0 polli:sm:p-0"
                        >
                            <button
                                type="button"
                                onClick={() => toggleQuestion(index)}
                                aria-expanded={isOpen}
                                aria-controls={`${questionId}-answer`}
                                className={cn(
                                    "polli-control flex w-full items-center justify-between gap-4 p-3.5 text-left font-medium text-theme-text-soft transition-colors hover:bg-theme-fill-wash focus-visible:bg-theme-fill-wash sm:p-4",
                                    isOpen
                                        ? "rounded-t-card bg-theme-fill-wash/65"
                                        : "rounded-card",
                                )}
                            >
                                <span className="flex-1">{item.question}</span>
                                <span
                                    aria-hidden="true"
                                    className="text-2xl flex-shrink-0 font-normal"
                                >
                                    {isOpen ? "−" : "+"}
                                </span>
                            </button>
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
                                    {expanded.has(index) && (
                                        <div className="flex flex-col gap-3 p-3.5 font-normal text-theme-text-base sm:p-4">
                                            <Markdown>{item.answer}</Markdown>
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
                })}
            </div>
        </>
    );
};
