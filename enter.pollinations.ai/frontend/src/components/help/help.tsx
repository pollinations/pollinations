import {
    CardIcon,
    ChevronIcon,
    CodeIcon,
    Heading,
    InlineLink,
    KeyIcon,
    RocketIcon,
    ShieldCheckIcon,
    SparklesIcon,
    Surface,
    WalletIcon,
    WarningIcon,
} from "@pollinations/ui";
import { Markdown } from "@pollinations/ui/markdown";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { type ComponentType, memo, useEffect, useRef, useState } from "react";
import { genDocsUrl } from "../../config.ts";
import { CatalogSearchInput } from "../catalog-search-input.tsx";
import { PriceExamples } from "../models/price-examples.tsx";
import styles from "./help.module.css";
import {
    findHelpQuestion,
    type HelpQuestion,
    helpSections,
    searchHelp,
} from "./help-topics.ts";

const topics: Record<
    string,
    { icon: ComponentType<{ className?: string }>; label: string }
> = {
    "start-here": { icon: RocketIcon, label: "Start here" },
    "something-went-wrong": { icon: WarningIcon, label: "Troubleshooting" },
    "what-can-i-make": { icon: SparklesIcon, label: "Create" },
    "credits-and-quests": { icon: WalletIcon, label: "Credits & Quests" },
    "payments-and-refunds": { icon: CardIcon, label: "Payments" },
    "keys-and-connected-apps": { icon: KeyIcon, label: "Keys & apps" },
    "build-publish-and-earn": { icon: CodeIcon, label: "Build & earn" },
    "privacy-and-safety": { icon: ShieldCheckIcon, label: "Privacy & safety" },
};

const Answer = memo(function Answer({ answer }: { answer: string }) {
    return (
        <Markdown className={styles.answer}>
            {answer.replaceAll(
                "https://gen.pollinations.ai/docs",
                genDocsUrl(),
            )}
        </Markdown>
    );
});

export function Help() {
    const [query, setQuery] = useState("");
    const hash = useRouterState({ select: (state) => state.location.hash });
    const navigate = useNavigate();
    const active = findHelpQuestion(hash);
    const clicked = useRef<string | null>(null);
    const results = query.trim() ? searchHelp(query) : undefined;

    function updateQuery(value: string) {
        setQuery(value);
        // The mobile search stays available even at the bottom of the page.
        const top = document.getElementById("faq");
        if (top && top.getBoundingClientRect().top < 0) top.scrollIntoView();
    }

    function select(id: string) {
        clicked.current = id;
        void navigate({
            to: "/help",
            hash: id,
            resetScroll: false,
            hashScrollIntoView: false,
        });
    }

    useEffect(() => {
        const inline = clicked.current === hash;
        clicked.current = null;
        if (!inline) setQuery("");
        const id = active?.anchors[0] ?? hash;
        if (!id) return;
        const frame = requestAnimationFrame(() => {
            const target = document.getElementById(id);
            if (
                target &&
                (!inline || target.getBoundingClientRect().top < 72)
            ) {
                target.scrollIntoView({ block: "start" });
            }
        });
        return () => cancelAnimationFrame(frame);
    }, [hash, active]);

    function questionRow(item: HelpQuestion, preview?: string) {
        const id = item.anchors[0];
        const open = active?.anchors[0] === id;
        return (
            <details
                key={id}
                id={id}
                open={open}
                className="min-w-0 scroll-mt-2 lg:scroll-mt-16 rounded-card bg-surface-opaque [&:not([open]):hover]:bg-theme-fill-wash"
                onToggle={(event) => {
                    // Native toggles include keyboard activation and browser Find.
                    if (event.currentTarget.open !== open)
                        select(open ? "" : id);
                }}
            >
                <summary className="polli-control cursor-pointer list-none rounded-card px-3.5 py-3 sm:px-4 [&::-webkit-details-marker]:hidden">
                    <h3 className="flex items-center justify-between gap-3 text-left font-body text-base font-semibold tracking-normal leading-snug text-theme-text-strong">
                        <span className="min-w-0">
                            {preview && (
                                <span className="mb-1 block text-xs font-medium text-theme-text-muted">
                                    {item.topic}
                                </span>
                            )}
                            {item.question}
                            {preview && !open && (
                                <span className="mt-1 block truncate text-sm font-normal text-theme-text-base">
                                    {preview}
                                </span>
                            )}
                        </span>
                        <ChevronIcon
                            expanded={open}
                            className="size-4 shrink-0 text-theme-text-muted"
                        />
                    </h3>
                </summary>
                <div className="flex min-w-0 flex-col gap-3 px-3.5 pb-4 pt-1 font-normal text-theme-text-base sm:px-4">
                    <Answer answer={item.answer} />
                    {open && id === "how-much-does-a-generation-cost" && (
                        <PriceExamples />
                    )}
                </div>
            </details>
        );
    }

    return (
        <div
            id="faq"
            className="flex min-w-0 scroll-mt-2 lg:scroll-mt-16 flex-col gap-3"
        >
            <Surface
                variant="panel"
                className={
                    results
                        ? "flex flex-col gap-4 max-lg:contents"
                        : "flex flex-col gap-4"
                }
            >
                <Heading
                    as="h1"
                    size="section"
                    className={results ? "max-lg:sr-only" : undefined}
                >
                    Help
                </Heading>
                <div className="flex items-center gap-3 max-lg:fixed max-lg:inset-x-3 max-lg:top-0 max-lg:z-20 max-lg:h-16 max-lg:pl-13">
                    <div className="min-w-0 flex-1">
                        <CatalogSearchInput
                            label="Search help"
                            value={query}
                            onChange={updateQuery}
                        />
                    </div>
                    {query && (
                        <InlineLink
                            as="button"
                            type="button"
                            size="sm"
                            onClick={() => updateQuery("")}
                        >
                            Clear
                        </InlineLink>
                    )}
                </div>
                {!results && (
                    <nav
                        aria-label="Help topics"
                        className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 sm:gap-2"
                    >
                        {helpSections.map(({ id, title }) => (
                            <Link
                                key={id}
                                to="/help"
                                hash={id}
                                resetScroll={false}
                                className="polli-control rounded-full bg-surface-opaque px-1.5 py-2 text-center text-sm font-medium text-theme-text-strong hover:bg-theme-fill-wash"
                            >
                                {topics[id]?.label ?? title}
                            </Link>
                        ))}
                    </nav>
                )}
            </Surface>
            {results ? (
                <Surface
                    variant="panel"
                    as="section"
                    className="flex flex-col gap-2"
                >
                    <Heading
                        as="h2"
                        size="section"
                        className="mb-2"
                        aria-live="polite"
                    >
                        {results.length ? "Search results" : "No results"}
                    </Heading>
                    {results.length ? (
                        results.map((item) => questionRow(item, item.preview))
                    ) : (
                        <p>
                            Try a shorter search or{" "}
                            <InlineLink
                                as="button"
                                type="button"
                                onClick={() => updateQuery("")}
                            >
                                browse all topics
                            </InlineLink>
                            .
                        </p>
                    )}
                </Surface>
            ) : (
                helpSections.map(({ id, title, questions }) => {
                    const Icon = topics[id]?.icon;
                    return (
                        <Surface
                            as="section"
                            key={id}
                            id={id}
                            variant="panel"
                            className="flex scroll-mt-2 lg:scroll-mt-16 flex-col gap-2 sm:gap-2.5"
                        >
                            <Heading
                                as="h2"
                                size="section"
                                className="mb-2 flex items-center gap-2.5"
                            >
                                {Icon && (
                                    <Icon
                                        aria-hidden="true"
                                        className="size-5 shrink-0 text-theme-text-muted"
                                    />
                                )}
                                {title}
                            </Heading>
                            {questions.map((item) => questionRow(item))}
                        </Surface>
                    );
                })
            )}
            {(!results || results.length === 0) && (
                <Surface
                    variant="panel"
                    as="section"
                    className="flex flex-col gap-2"
                >
                    <Heading as="h2" size="section">
                        Still stuck?
                    </Heading>
                    <p>
                        Ask on{" "}
                        <InlineLink href="https://discord.gg/k9F7SyTgqn">
                            Discord
                        </InlineLink>
                        ,{" "}
                        <InlineLink href="mailto:hello@pollinations.ai">
                            email support
                        </InlineLink>{" "}
                        or check the{" "}
                        <InlineLink href="https://model-monitor.pollinations.ai">
                            model monitor
                        </InlineLink>
                        .
                    </p>
                </Surface>
            )}
        </div>
    );
}
